import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { epAuthBucket, mintCreds, mintLifecycleUid, newIdentity, setupSpaceStreams } from "@cotal-ai/core";
import { createLocalJWKSet, SignJWT } from "jose";
import {
  admitMember, admitMemberDocuments, commitMembershipEnd, commitMembershipEndDocuments, dropAttempt, endKey, installIntent,
  installIntentDocuments, policyOf, reserveChange, setStartedMark,
} from "../src/channel-tag-policy-head.js";
import { logTime } from "../src/channel-tag-log-broker.js";
import { policyRelease } from "../src/channel-tag-release.js";
import { ConnectLimiter } from "../src/connect-limit.js";
import { deriveOwnerForIdpSubject } from "../src/derive.js";
import { createIdpBridge } from "../src/idp.js";
import { createUserTokenIssuer, generateSigningKey } from "../src/issuer.js";
import { grantActor, grantManagedActor, ledgerAuthorizeGrant, newActorToken } from "../src/ledger.js";
import { openLifecycleRegistry } from "../src/lifecycle-registry.js";
import { policyDocumentLocator, policyDocumentName, type PolicyEntity } from "../src/policy-change-document.js";
import { readPolicy, writePolicyHead, type PolicyWriteBuild } from "../src/policy-head-write.js";
import type { ReleasePolicy, ReleaseSubject } from "../src/release-policy.js";
import { handleExchange, LOOPBACK_POLICY, makePublicPolicy } from "../src/service-exchange-routes.js";
import { handleManagerServiceAuthority, handleVerifyManagedAgentEnrollment } from "../src/service-manager-routes.js";
import { handleChatSession } from "../src/service-routes.js";
import { openAuthAuthorityPlaneWithCustody, type HandlerCtx } from "../src/service.js";
import { fixture } from "./_channel-tag-decision-fixture.js";
import { startEvictionRail } from "./_display-label-regrant.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { completeEmptyStart, openPolicyTestWorld, type Opened } from "./_policy-store-cells.js";
import { hex } from "./_policy-start-fixture.js";

const idpIssuer = "https://policy-release.example", audience = "release-user", dmAudience = "release-dm";
const ownerSecret = "fixture-account-secret".padEnd(32, "s"), capability = "policy-release-loopback";
const cap = { authorization: `Bearer ${capability}`, "content-type": "application/json" };
export const ownerFor = (subject: string) => deriveOwnerForIdpSubject(ownerSecret, idpIssuer, subject);
export const person = (owner: string) => ({ kind: "person", owner }) as const;
export const entity = (id: string) => ({ kind: "person", id }) as const;
export const authStream = (space: string) => `KV_${epAuthBucket(space)}`;

export type ReleaseWorld = Awaited<ReturnType<typeof openReleaseWorld>>;
export type ReleaseCell = (broker: HostedAuthFixture, account: HostedAuthAccount) => Promise<void>;

async function openReleaseWorld(broker: HostedAuthFixture, account: HostedAuthAccount, tagged: Awaited<ReturnType<typeof fixture>>, inject: boolean) {
  const world = await openPolicyTestWorld(tagged, account);
  assert.equal(tagged.inspector.nc.info?.version, "2.15.1");
  assert.notEqual(tagged.inspector.nc, tagged.writer.nc);
  const registry = await openLifecycleRegistry(tagged.inspector.nc, account.space);
  let documentReads = 0;
  const hold: { beforeRelease?: (subject: ReleaseSubject) => Promise<void>; afterRelease?: (subject: ReleaseSubject) => Promise<void>;
    afterAdmit?: (subject: ReleaseSubject) => Promise<void>;
    /** Runs when a request of a Manager was let in and before its work begins. */
    beforeWork?: () => Promise<void>;
    /** While it is set, the store answers no read of a policy document. */
    unreadable?: boolean } = {};
  const counted = { ...world.observer, policy: { ...world.observer.policy, readDocuments: (names: readonly string[]) => {
    documentReads++;
    if (hold.unreadable) return Promise.resolve({ status: "unavailable" as const });
    return world.observer.policy.readDocuments(names);
  } } };
  const live = policyRelease({ store: counted, registry, dir: account.stateDir });
  const checks: ["admit" | "release", ReleaseSubject][] = [];
  const policy: ReleasePolicy = {
    admit: async subject => { checks.push(["admit", subject]); await live.admit(subject); await hold.afterAdmit?.(subject); },
    release: async subject => { checks.push(["release", subject]); await hold.beforeRelease?.(subject); await live.release(subject); await hold.afterRelease?.(subject); },
  };
  const plane = await openAuthAuthorityPlaneWithCustody({ server: broker.servers, space: account.space, dir: account.stateDir,
    identityRoot: account.stateDir, identityStore: account.store, dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! },
    chatSweepMs: 3_600_000, nativeIssuancePruneMs: 3_600_000, log: () => {} }, undefined, inject ? policy : undefined);
  return { ...world, registry, live, policy, checks, hold, plane, account, broker, documentReads: () => documentReads };
}

/** With `retires` the stock delivery service runs beside the plane: a lifecycle retires only after it has verified that no connection is left. */
export function withWorld(run: (world: ReleaseWorld) => Promise<void>, { inject = true, retires = false, pluginChannels = false } = {}): ReleaseCell {
  return async (broker, account) => {
    const tagged = await fixture(broker, account, { maxRetainedMessages: 128 });
    try {
      await setupSpaceStreams({ space: account.space, servers: broker.servers, pluginChannels,
        creds: await mintCreds(account.auth, newIdentity(), "provisioner", { pluginChannelsEnabled: pluginChannels }) });
      const rail = retires ? await startEvictionRail(account, broker.servers) : undefined;
      try {
        const world = await openReleaseWorld(broker, account, tagged, inject);
        try { await run(world); }
        finally { await world.plane.close(); }
      } finally { await rail?.close(); }
    } finally { await tagged.close(); }
  };
}

export const write = async (world: Opened, build: PolicyWriteBuild, reads: Parameters<typeof writePolicyHead>[1]["reads"] = () => []) => {
  const result = await writePolicyHead(world.store, { reads, build });
  assert(result.status === "landed", result.status);
  return result.head;
};

export async function begin(world: ReleaseWorld, owners: readonly string[], inProgress = false) {
  const mark = hex(400);
  await write(world, head => setStartedMark(head, mark));
  if (!inProgress) await completeEmptyStart(world, mark);
  for (const [index, owner] of owners.entries()) {
    await write(world, (head, docs) => admitMember(head, docs, { person: owner, fresh: hex(410 + index) }, new Map()), admitMemberDocuments);
  }
  return mark;
}

export async function openEnd(world: ReleaseWorld, owner: string, n: number, altered: PolicyEntity[] = [], unresolved: PolicyEntity[] = []) {
  const changeId = hex(n), attempt = `release-${n}`;
  const read = await readPolicy(world.observer);
  assert(read.status === "read");
  const change = { kind: "end-membership", person: owner } as const;
  const input = { changeId, attempt, receiptKey: endKey(changeId), base: policyOf(read.head).revision, change, altered, reach: [entity(owner)], unresolved };
  await write(world, head => {
    const at = logTime(world.store.log);
    return reserveChange(head, world.change.reservationOf(input, head, at), at);
  });
  const plan = world.change.planFor(input), name = policyDocumentName(changeId, plan), bytes = world.change.documents[name];
  assert(bytes && await world.store.policy.putDocument(name, bytes) === "stored");
  await write(world, (head, docs) => installIntent(head, docs, { ...input, plan }), () => installIntentDocuments({ changeId, plan }));
  let inputs: ReturnType<typeof policyDocumentLocator> | undefined;
  if (unresolved.length > 0) {
    const bytes = new TextEncoder().encode(JSON.stringify([{ revision: input.base, name: "fixture" }]));
    inputs = policyDocumentLocator(world.change.nextToken(), bytes);
    assert.equal(await world.store.policy.putDocument(policyDocumentName(changeId, inputs), bytes), "stored");
  }
  return {
    plan: name,
    changeId,
    drop: () => write(world, head => dropAttempt(head, { changeId, attempt })),
    commit: (open?: true, obligations: Parameters<typeof commitMembershipEnd>[2]["obligations"] = []) => write(world,
      (head, docs) => commitMembershipEnd(head, docs, { changeId, attempt, altered, unresolved, open,
        inputs, decisions: [], obligations, at: logTime(world.store.log), token: world.change.nextToken() }), head => commitMembershipEndDocuments(head, changeId)),
  };
}

export async function authImage(world: ReleaseWorld) {
  const manager = world.observer.log.manager, stream = authStream(world.account.space);
  const { state } = await manager.streams.info(stream);
  const rows = new Map<number, unknown>();
  for (let seq = state.first_seq; seq > 0 && seq <= state.last_seq; seq++) {
    const msg = await manager.streams.getMessage(stream, { seq }).catch(error => {
      if (error?.code === 404 || error?.code === 10037 || error?.api_error?.err_code === 10037) return null;
      throw error;
    });
    if (msg) rows.set(msg.seq, [msg.subject, Buffer.from(msg.data), msg.header?.toString()]);
  }
  return { last: state.last_seq, count: state.messages, rows };
}

const row = (owner: string, actor: string) => ({ owner, actor, lifecycleUid: mintLifecycleUid(), scope: ["admin", "spawn", "supervise"],
  allowSubscribe: ["general"], allowPublish: ["general"] });
export function human(world: ReleaseWorld, name: string, actor = "cli") {
  const grant = row(ownerFor(name), actor);
  grantActor(world.account.stateDir, grant);
  return { ...grant, interactive: true, name };
}
export function managed(world: ReleaseWorld, owner: string, actor: string, parent?: string) {
  const grant = row(owner, actor), secret = newActorToken();
  const stored = grantManagedActor(world.account.stateDir, { ...grant, scope: [], tokenHash: secret.tokenHash, custody: { kind: "foreground" }, ...(parent ? { parent } : {}) });
  return { ...grant, stored, actorToken: secret.actorToken };
}

export async function withHttp<T>(world: ReleaseWorld, run: (routes: Awaited<ReturnType<typeof httpRoutes>>) => Promise<T>): Promise<T> {
  const routes = await httpRoutes(world);
  try { return await run(routes); }
  finally { await routes.close(); }
}

async function httpRoutes(world: ReleaseWorld) {
  const space = world.account.space, dir = world.account.stateDir;
  const signing = await generateSigningKey(), issuer = createUserTokenIssuer({ issuer: "policy-release-smoke", key: signing });
  const idp = { issuer: idpIssuer, audience, key: createLocalJWKSet({ keys: [signing.publicJwk] }) };
  const authorizeActor = ledgerAuthorizeGrant(dir), mintConnectCredential = world.plane.mintConnectCredential;
  const connectLimiter = new ConnectLimiter();
  const bridge = createIdpBridge({ idp, space, spaceSecret: ownerSecret, issuer, authorizeActor, mintConnectCredential, dmReaderAudience: dmAudience, connectLimiter });
  const instanceId = mintLifecycleUid();
  const ctx = { ...world.plane, managerServiceAuthority: async (args: Parameters<typeof world.plane.issueManagerServiceAuthority>[0]) => { await world.hold.beforeWork?.(); return world.plane.issueManagerServiceAuthority(args); }, secrets: world.account.store, bridge, bridgeIdp: idp, ownerSecret, authorizeActor, issuer, dir, space, mintConnectCredential,
    failures: [], badCaps: [], cap: capability, connectLimiter,
    selectManagerInstance: async () => instanceId,
    verifySession: async () => ({ endpoint: "smoke", sessionId: "s".repeat(22), epoch: 1, instanceId, exp: Math.floor(Date.now() / 1000) + 60 }),
  } as unknown as HandlerCtx;
  const publicFace = makePublicPolicy(false);
  const server = createServer((req, res) => {
    const policy = req.url?.startsWith("/public/") ? publicFace : LOOPBACK_POLICY;
    const op = req.url?.split("/").at(-1);
    const answer = op === "open" || op === "bearer" ? handleChatSession(req, res, ctx, policy, op)
      : op === "manager-service-authority" ? handleManagerServiceAuthority(req, res, ctx, policy)
        : op === "verify-enrollment" ? handleVerifyManagedAgentEnrollment(req, res, ctx) : handleExchange(req, res, ctx, policy);
    void answer.catch(error => res.destroy(error instanceof Error ? error : new Error(String(error))));
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: object, path = "/exchange") => fetch(base + path, { method: "POST", headers: cap, body: JSON.stringify(body) });
  const proof = (name: string, dm?: { actor: string; lifecycleUid: string }) => new SignJWT(dm ? { purpose: "dm-reader", actor: dm.actor, lifecycle: dm.lifecycleUid, space } : {})
    .setProtectedHeader({ alg: "EdDSA", kid: signing.kid }).setSubject(name).setIssuer(idpIssuer).setAudience(dm ? dmAudience : audience)
    .setIssuedAt().setExpirationTime("5m").sign(signing.privateKey);
  return { issuer, proof, post, instanceId, failures: ctx.failures, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}
