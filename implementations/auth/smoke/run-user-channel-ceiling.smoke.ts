/** Run: pnpm exec tsx implementations/auth/smoke/run-user-channel-ceiling.smoke.ts */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  actorLedgerSource, chatStream, chatSubject, createSpaceAuth, DEV_OWNER, epCall, invokeCommand, issuedUserCaller,
  mintAcceptedToken, mintCreds, mintGeneration, mintLifecycleUid, newIdentity, registry, resolveService,
  permissionsFor, setupSpaceStreams, standaloneConnectOpts, withIssuerSession,
  type CotalMessage, type IssuedCaller, type RemoteManagerAuthorityMaterial,
  type RemoteManagerAuthorityRequest, type RemoteRunAdmissionResult, type RemoteRunAttemptResult,
  type RemoteRunSubmissionResult, type RunStatusView, type RunSubmissionView, type RuntimeProvider, type SpaceAuth,
} from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { authDir, recordMesh, saveSpaceAuth } from "@cotal-ai/workspace";
import { bootBroker } from "../../manager/smoke/_boot-broker.js";
import { Manager, managerClusterArtifacts, registerRemoteManagerAuthority } from "../../manager/src/index.js";
import * as remote from "../../manager/src/remote-authority.js";
import "../../runtime/src/index.js";
import { openAuthorityClient, remoteManagerRegistrationProof } from "../src/authority-client.js";
import { deriveOwnerForIdpSubject, grantActor, loadOwnerSecret, revokeActor, startAuthService, type AuthServiceHandle } from "../src/index.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const allowed = "build", forbidden = "private", text = "wake the run";
const home = mkdtempSync(join(tmpdir(), "cotal-run-ceiling-home-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = home;

const runtime: RuntimeProvider = { kind: "runtime", name: "run-ceiling-fixture", available: () => true, create: () => ({
  kind: "run-ceiling-fixture", streamsTerminal: false, spawn: () => { throw new Error("this fixture starts no agent processes"); },
}) };
registry.register(runtime);

let passed = 0, failed = 0;
async function cell(name: string, check: () => Promise<void>): Promise<void> {
  try {
    await check();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    const detail = error instanceof assert.AssertionError ? error.message : error instanceof Error ? error.name : typeof error;
    console.error(`  ✗ ${name} (${detail})`);
  }
}

type Client = Awaited<ReturnType<typeof managerClient>>;
async function managerClient(nc: NatsConnection, space: string, caller: IssuedCaller, instanceId?: string) {
  const service = await resolveService(nc, space, "manager", caller, {
    ...(instanceId !== undefined ? { instanceId, optionalCommands: ["run-start-keyed"] } : {}),
    commands: ["run-start", "run-status"], deadlineMs: 10_000,
  });
  return { nc, space, caller, service, call: async (command: string, args: Record<string, unknown>) =>
    (await invokeCommand(nc, space, service, command, args, { deadlineMs: 10_000 })).reply };
}

function program(channel: string): string {
  return `const heard = await wait(message(channel(${JSON.stringify(channel)}), { matches: "^${text}$" }), { name: "heard" });
assert(heard.from.name === "poster", "received the other member's message");`;
}

async function postMessage(nc: NatsConnection, space: string, owner: string, actor: string, channel: string) {
  const message: CotalMessage = {
    id: `m-${Date.now()}`, ts: Date.now(), space, channel,
    from: { id: `${owner}.${actor}`, name: "poster" }, parts: [{ kind: "text", text }],
  };
  await jetstream(nc).publish(chatSubject(space, owner, actor, channel), JSON.stringify(message));
}

/** DeliverPolicy.New skips history. Publish only after the actual wait consumer exists. */
async function startRun(client: Client, source: string, keyed = false): Promise<string> {
  const command = keyed ? "run-start-keyed" : "run-start";
  const started = keyed
    ? (await invokeCommand(client.nc, client.space, client.service, command, { source }, { id: mintLifecycleUid(), deadlineMs: 10_000 })).reply
    : await client.call(command, { source });
  assert.ok(started.ok, `run-start must succeed (${started.error?.code})`);
  const { runId } = started.data as RunSubmissionView;
  assert.ok(runId, "run-start must return a run id");
  return runId;
}

async function observeRun(client: Client, runId: string, onRunning?: () => Promise<void>): Promise<RunStatusView> {
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    const reply = await client.call("run-status", { runId });
    if (!reply.ok && reply.error?.code === "not-found") { await delay(50); continue; }
    assert.ok(reply.ok, `run-status must succeed (${reply.error?.code})`);
    const view = reply.data as RunStatusView;
    if (view.status && view.status.state !== "running") return view;
    await onRunning?.();
    await delay(50);
  }
  throw new Error("run did not reach a terminal outcome");
}

async function driveWait(client: Client, observer: NatsConnection, channel: string, post: () => Promise<void>, keyed = false): Promise<RunStatusView> {
  const runId = await startRun(client, program(channel), keyed);
  const jsm = await jetstreamManager(observer, { checkAPI: false });
  const stream = chatStream(client.space), filter = chatSubject(client.space, "*", "*", channel);
  let posted = false;
  const view = await observeRun(client, runId, async () => {
    if (!posted && (await jsm.consumers.list(stream).next()).some(c => c.name.startsWith("wfw_") && c.config.filter_subject === filter)) {
      await post();
      posted = true;
    }
  });
  assert.ok(view.status?.state !== "completed" || posted, "the run cannot complete before the fixture sends the message");
  if (!posted) await post();
  return view;
}

function waitRefusal(view: RunStatusView, channel: string): string | undefined {
  const wait = view.journal.find(row => row.kind === "step" && row.effect === "wait" && row.name === "heard" && row.state === "settled");
  if (wait?.kind !== "step") return undefined;
  const expected = `run ${view.runId} is not admitted to read channel "${channel}" (SPEC 14.8)`;
  // Only print the known admission refusal, never arbitrary endpoint or authentication errors.
  return [wait.errorMessage, view.status?.failure?.message].some(message => message?.includes(expected)) ? expected : undefined;
}

const generatedRoom = 'await conclave([], async (room) => room.channel, { name: "room" });';

async function assertGeneratedRoomDenied(client: Client, direction: "read" | "publish to"): Promise<void> {
  const view = await observeRun(client, await startRun(client, generatedRoom));
  assert.equal(view.status?.state, "failed");
  assert.ok(new RegExp(`is not admitted to ${direction} channel "conclave-[a-f0-9]{12}"`).test(view.status.failure?.message ?? ""));
}

function assertWaitCompleted(view: RunStatusView, channel: string): void {
  const refusal = waitRefusal(view, channel);
  if (refusal) console.error(`  channel wait refusal: ${refusal}`);
  assert.equal(view.status?.state, "completed", `expected a completed run, got ${view.status?.state ?? "no status"}`);
}

function assertWaitDenied(view: RunStatusView, channel: string): void {
  assert.equal(view.status?.state, "failed");
  assert.ok(waitRefusal(view, channel), "the wait must fail at the channel admission check");
}

async function assertSuppliedCeilingRefused(client: Client): Promise<void> {
  const command = client.service.commands.get("run-start");
  assert.ok(command);
  const { instanceId, epoch } = client.service.responder;
  // Send the invalid arguments with the real contract digests so the served schema is exercised.
  const validate = Object.assign(() => true, { errors: null, schema: command.contract.input.validate.schema });
  const contract = { ...command.contract, input: { ...command.contract.input, validate } };
  const { reply } = await epCall(client.nc, client.space, { mode: "inst", instanceId, epoch }, {
    endpoint: "manager", command: "run-start", caller: client.caller, contract, bind: { instanceId, epoch },
    args: { source: program(allowed), ceiling: {
      publish: { allow: { mode: "all" }, deny: [] }, subscribe: { allow: { mode: "all" }, deny: [] },
    } },
  }, { deadlineMs: 10_000 });
  assert.equal(reply.ok, false);
  assert.equal(reply.error?.code, "bad-request");
  assert.ok(reply.error?.message.includes('"ceiling"'));
}

async function hostedManager(
  fx: Awaited<ReturnType<typeof startHostedAuthFixture>>, owner: string, service: AuthServiceHandle,
  idpToken: string, state: remote.RemoteManagerIdentityState,
): Promise<Manager> {
  const account = fx.accounts[0]!;
  const authority = (request: RemoteManagerAuthorityRequest) => authPost<RemoteManagerAuthorityMaterial>(service, "/manager-service-authority", { idpToken, request });
  const prepared = await authority(remote.remoteManagerAuthorityRequest(state, "cli", "prepare"));
  const registered = await registerRemoteManagerAuthority({ space: account.space, server: fx.servers, owner, instanceId: state.instanceId,
    serveActor: prepared.actors.serve, prepareCreds: remote.materialCredential(prepared, "executor", state.identities.executor), tlsRequired: false, evict: async () => [] });
  const cluster = managerClusterArtifacts(), contractArtifacts = [cluster.document, cluster.manifest];
  const activated = await authority(remote.remoteManagerAuthorityRequest(state, "cli", "activate", {
    registrationProof: remoteManagerRegistrationProof(owner, state, contractArtifacts), contractArtifacts,
  }));
  const proof = remote.currentRegistrationProof(activated);
  const supervisorCreds = remote.materialCredential(prepared, "supervisor", state.identities.supervisor);
  const standing = remote.remoteStandingBundleRenewal({ state, owner, registrationProof: proof, supervisorCreds, call: authority });
  const root = join(fx.dir, "manager-root");
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  const unused = async (): Promise<never> => { throw new Error("this fixture opens no agent or terminal session"); };
  return new Manager({ space: account.space, servers: fx.servers, workspaceRoot: root, runtime: runtime.name, remoteAuthority: {
    ...standing, owner, actors: prepared.actors, instanceId: state.instanceId, lifecycleUid: state.lifecycleUid, identities: state.identities, supervisorCreds,
    executorCreds: remote.materialCredential(prepared, "executor", state.identities.executor),
    renewExecutor: async () => remote.materialCredential(await authority(remote.remoteManagerAuthorityRequest(state, "cli", "renew", { registrationProof: proof })), "executor", state.identities.executor),
    serveCreds: remote.materialCredential(activated, "serve", state.identities.serve),
    goalWriterCreds: remote.materialCredential(activated, "goalWriter", state.identities.goalWriter),
    sessionLedgerCreds: remote.materialCredential(activated, "sessionLedger", state.identities.sessionLedger), serveGrant: registered.serveGrant,
    mintSessionServing: unused, mintRetirementRequester: unused, prepareAgentRetirement: unused, validateRetainedAgent: unused, enrollManagedAgent: unused,
    agentBearerExchangeUrl: service.publicUrl!,
    scanGoalIndex: async () => {
      const request = remote.remoteManagerGoalIndexScanRequest(state, "cli", proof, registered.processEpoch);
      return remote.remoteManagerGoalIndexEntries(await authPost(service, "/manager-service-authority", { idpToken, request }), request, owner);
    },
    authorizeAdmin: async (caller) => {
      const request = remote.remoteManagerAdminAuthorizationRequest(state, "cli", proof, registered.processEpoch, caller);
      return remote.remoteManagerAdminAuthorized(await authPost(service, "/manager-service-authority", { idpToken, request }), request, owner);
    },
    runHosting: remote.remoteRunHosting({ state, owner, registrationProof: proof, accountPublicKey: account.accountPublicKey, processEpoch: registered.processEpoch,
      requestRunAdmission: request => authPost<RemoteRunAdmissionResult>(service, "/manager-service-authority", { idpToken, request }),
      requestRunSubmission: request => authPost<RemoteRunSubmissionResult>(service, "/manager-service-authority", { idpToken, request }),
      requestRunAttempt: request => authPost<RemoteRunAttemptResult>(service, "/manager-service-authority", { idpToken, request }),
      call: authority,
    }),
  } });
}

function authRequest(service: AuthServiceHandle, path: string, body: unknown): Promise<Response> {
  return fetch(`${service.url}${path}`, { method: "POST", headers: {
    "content-type": "application/json", authorization: `Bearer ${service.cap}`,
  }, body: JSON.stringify(body) });
}

async function authPost<T>(service: AuthServiceHandle, path: string, body: unknown): Promise<T> {
  const response = await authRequest(service, path, body);
  assert.ok(response.ok, `${path} refused (HTTP ${response.status})`);
  return await response.json() as T;
}

async function observerFor(servers: string, auth: Awaited<ReturnType<typeof createSpaceAuth>>, space: string) {
  return openAuthorityClient({ server: servers, space, dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    label: "run-ceiling-observer", grants: id => ({ publish: [`$JS.API.CONSUMER.LIST.${chatStream(space)}`], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
}

/** A native deny is expressible in issued permissions, but not in an actor ledger row. */
async function callerWithDeny(auth: SpaceAuth, servers: string, instanceId: string, owner: string, actor: string, uid: string) {
  const { space } = auth;
  const caller: IssuedCaller = { owner, actor, uid, generation: mintGeneration(Math.floor(Date.now() / 1000) + 600) };
  const issued = { generation: caller.generation, acceptedToken: mintAcceptedToken() };
  const native = permissionsFor("manager-caller", space, { owner, actor, lifecycleUid: uid, connId: actor }, {
    managerInstanceId: instanceId, capabilities: ["run"], issued, ledgerKind: "interactive",
  });
  const pub = (native.pub as { allow: string[] }).allow;
  const sub = (native.sub as { allow: string[] }).allow.slice(1);
  const deny = chatSubject(space, "*", "*", "team.secret");
  const fixture = await openAuthorityClient({ server: servers, space, dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    label: "run-ceiling-native-deny", grants: id => ({ publish: pub, subscribe: [`_INBOX_${id}.>`, ...sub] }), log: () => {} });
  try {
    await withIssuerSession({ servers, space, auth, tls: false }, async session => {
      const prepared = await session.store.stage({ version: 1, ref: { space, ...caller }, sources: [actorLedgerSource(space, owner, actor, uid)],
        permissions: { publish: { allow: { mode: "patterns", patterns: pub }, deny: [] }, subscribe: { allow: { mode: "patterns", patterns: sub }, deny: [deny] } } });
      await session.store.release(prepared, async () => {});
    });
    return { fixture, client: await managerClient(fixture.nc, space, caller, instanceId) };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

async function userAuthCells(): Promise<void> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(publicKey), kid: "run-ceiling-idp", alg: "EdDSA" };
  const idp = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>(resolve => idp.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  const signIn = (subject: string) => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setSubject(subject)
    .setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);
  let fx: Awaited<ReturnType<typeof startHostedAuthFixture>> | undefined;
  let service: AuthServiceHandle | undefined, manager: Manager | undefined;
  const connections: NatsConnection[] = [];
  try {
    fx = await startHostedAuthFixture("run-ceiling", 1, { idpUrl: `${origin}/api/auth` });
    const { servers } = fx;
    const account = fx.accounts[0]!;
    const { space, auth, stateDir, store, accountPublicKey } = account;
    const secret = (await loadOwnerSecret(store, space))!;
    const owner = deriveOwnerForIdpSubject(secret, origin, "runner");
    const posterOwner = deriveOwnerForIdpSubject(secret, origin, "poster");
    // The participant manager's registering actor can read both channels; the actual starter cannot.
    grantActor(stateDir, { owner, actor: "cli", scope: ["admin", "spawn", "run", "supervise"], allowSubscribe: [">"], allowPublish: [">"] });
    const runner = grantActor(stateDir, { owner, actor: "runner", scope: ["run"], allowSubscribe: [allowed], allowPublish: [] });
    grantActor(stateDir, { owner: posterOwner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [allowed, forbidden, "team.>"] });
    const idpToken = await signIn("runner"), posterToken = await signIn("poster");
    await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    const active = service = await startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space,
      servers, stateDir, store, storeIdentity: store.identity, publicFace: { port: 0, trustedProxy: false } });
    const state = remote.loadOrCreateRemoteManagerIdentity(join(fx.dir, "manager-identity"), space);
    manager = await hostedManager(fx, owner, active, idpToken, state);
    await manager.start();
    const callerView = { view: "manager-caller", managerInstanceId: state.instanceId };
    const dial = async (body: Record<string, unknown>) => {
      const { token } = await authPost<{ token: string }>(active, "/exchange", body);
      const nonce = mintLifecycleUid();
      const nc = await connect({ servers, authenticator: [credsAuthenticator(new TextEncoder().encode(account.sentinelCreds)), tokenAuthenticator(token)],
        name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0, timeout: 5000 });
      connections.push(nc);
      return { nc, nonce };
    };
    const dialMember = async (row: typeof runner) => {
      const { nc, nonce } = await dial({ idpToken, actor: row.actor, ...callerView });
      const caller = await issuedUserCaller(nc, space, nonce, { owner, actor: row.actor, uid: row.lifecycleUid! });
      return managerClient(nc, space, caller, state.instanceId);
    };
    const client = await dialMember(runner);
    const { nc: poster } = await dial({ idpToken: posterToken, actor: "cli" });
    const observer = await observerFor(servers, auth, space);
    try {
      const post = (channel: string) => postMessage(poster, space, posterOwner, "cli", channel);
      const run = (channel: string, from = client, keyed = false) =>
        driveWait(from, observer.nc, channel, () => post(channel), keyed);
      await cell("user-auth: a ledger-authorized channel wait completes on another member's post", async () => {
        assertWaitCompleted(await run(allowed), allowed);
      });
      await cell("user-auth: the manager's read reach does not admit a channel denied to the starter", async () => {
        assertWaitDenied(await run(forbidden), forbidden);
      });
      await cell("user-auth: manager-caller exchange refuses an authenticated principal with no ledger row", async () => {
        const response = await authRequest(active, "/exchange", { idpToken: await signIn("ungranted"), actor: "cli", ...callerView });
        assert.equal(response.status, 401);
        const body = await response.json() as { error?: string; token?: string };
        assert.ok(body.token === undefined, "the exchange must not return a bearer");
        assert.ok(body.error?.includes('actor "cli" is not granted for this user'));
      });
      await cell("user-auth: the run-start endpoint refuses a caller-supplied ceiling", () => assertSuppliedCeilingRefused(client));
      await cell("user-auth keyed: the starter's allowed channel wakes the run", async () => {
        assertWaitCompleted(await run(allowed, client, true), allowed);
      });
      await cell("user-auth keyed: the starter's out-of-grant channel is refused", async () => {
        assertWaitDenied(await run(forbidden, client, true), forbidden);
      });
      const grant = (actor: string, allowSubscribe: string[], lifecycleUid?: string) =>
        grantActor(stateDir, { owner, actor, scope: ["run"], allowSubscribe, allowPublish: [">"],
          ...(lifecycleUid !== undefined ? { lifecycleUid } : {}) });
      await cell("user-auth: a same-lifecycle narrowing before admission removes the channel", async () => {
        const row = grant("narrowed", [allowed, forbidden]);
        const oldConnection = await dialMember(row);
        grant(row.actor, [allowed], row.lifecycleUid);
        assertWaitDenied(await run(forbidden, oldConnection), forbidden);
      });
      const team = grant("team-reader", ["team.>"]);
      const wildcard = await dialMember(team);
      await cell("user-auth: a wildcard grant admits a concrete channel within its pattern", async () => {
        assertWaitCompleted(await run("team.build", wildcard), "team.build");
      });
      const denied = await callerWithDeny(auth, servers, state.instanceId, owner, team.actor, team.lifecycleUid!);
      try {
        await cell("user-auth: a native issued deny overrides the ledger wildcard for one channel", async () => {
          assertWaitDenied(await run("team.secret", denied.client), "team.secret");
        });
        await cell("user-auth: the same native deny leaves a sibling within the ledger wildcard readable", async () => {
          assertWaitCompleted(await run("team.build", denied.client), "team.build");
        });
      } finally { await denied.fixture.close(); }
      await cell("user-auth: a generated room still cannot exercise channel publish authority", async () => {
        await assertGeneratedRoomDenied(wildcard, "publish to");
      });
      await cell("user-auth: removing the starter's grant after wait open does not revoke the run", async () => {
        const row = grant("departing", [allowed]);
        const departing = await dialMember(row);
        const id = await startRun(departing, program(allowed));
        const jsm = await jetstreamManager(observer.nc, { checkAPI: false });
        let removed = false;
        const view = await observeRun(client, id, async () => {
          if (removed) return;
          const ready = (await jsm.consumers.list(chatStream(space)).next()).some(c => c.name.startsWith("wfw_") && c.config.filter_subject === chatSubject(space, "*", "*", allowed));
          if (!ready) return;
          assert.ok(revokeActor(stateDir, owner, row.actor));
          removed = true;
          await post(allowed);
        });
        assertWaitCompleted(view, allowed);
        assert.ok(removed);
      });
    } finally { await observer.close(); }
  } finally {
    try {
      await manager?.stop();
    } finally {
      for (const nc of connections) await nc.close();
      try { await service?.close(); }
      finally {
        try { await fx?.close(); }
        finally { await new Promise<void>(resolve => idp.close(() => resolve())); }
      }
    }
  }
}

async function staticCell(): Promise<void> {
  const space = `static-ceiling-${Date.now().toString(36)}`, root = join(home, "static-root");
  const auth = await createSpaceAuth(space);
  const broker = await bootBroker(auth);
  const { servers } = broker;
  let manager: Manager | undefined;
  const connections: NatsConnection[] = [];
  const open = async (creds: string) => {
    const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    connections.push(nc);
    return nc;
  };
  try {
    saveSpaceAuth(authDir(root), auth);
    recordMesh({ space, server: servers, root, mode: "auth", ts: new Date().toISOString() });
    await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    manager = new Manager({ space, servers, workspaceRoot: root, runtime: runtime.name });
    await manager.start();
    const identity = newIdentity(), uid = mintLifecycleUid();
    const issued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
    const creds = await withIssuerSession({ servers, space, auth, tls: false }, session =>
      mintCreds(auth, identity, "agent", { lifecycleUid: uid, capabilities: ["run"], expiresInSeconds: 300, issued,
        allowSubscribe: [allowed], allowPublish: [">"], issuance: { mode: "issue", store: session.store, accepted: session.accepted, sources: [] } }));
    const client = await managerClient(await open(creds), space, { owner: DEV_OWNER, actor: identity.id, uid, generation: issued.generation });
    const poster = newIdentity();
    const posterNc = await open(await mintCreds(auth, poster, "agent", { lifecycleUid: mintLifecycleUid(), allowSubscribe: [], allowPublish: [allowed] }));
    const observer = await observerFor(servers, auth, space);
    try {
      const view = await driveWait(client, observer.nc, allowed, () => postMessage(posterNc, space, DEV_OWNER, poster.id, allowed));
      assertWaitCompleted(view, allowed);
      await cell("static: a generated room gains no read grant from a concrete channel grant", () => assertGeneratedRoomDenied(client, "read"));
    } finally { await observer.close(); }
  } finally {
    try { await manager?.stop(); }
    finally {
      for (const nc of connections) await nc.close();
      await broker.stop();
    }
  }
}

try {
  try { await userAuthCells(); }
  catch (error) {
    failed++;
    console.error(`  ✗ user-auth fixture (${error instanceof Error ? error.name : typeof error})`);
  }
  await cell("static: an issued agent's channel wait completes on another agent's post", staticCell);
} finally {
  rmSync(home, { recursive: true, force: true });
}
emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
