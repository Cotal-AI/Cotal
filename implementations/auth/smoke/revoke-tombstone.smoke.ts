/**
 * Red cells for the durable managed-agent revoke tombstone and its interaction with retained-agent
 * validation over the real auth service HTTP route, real NATS JetStream registry, and file ledger.
 *
 * Run: pnpm smoke:revoke-tombstone:auth   (needs nats-server on PATH)
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  dmStream,
  epAuthBucket,
  epgateKey,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  remoteManagerServePrincipal,
  setupSpaceStreams,
  type RemoteManagedAgentEnrollmentRequest,
  type RemoteRetainedAgentValidationRequest,
} from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { openAuthorityClient, type AuthorityClient } from "../src/authority-client.js";
import {
  deriveOwnerForIdpSubject,
  ensurePinnedIdp,
  findManagedActor,
  grantActor,
  grantManagedActor,
  loadOwnerSecret,
  newActorToken,
  remoteManagerCurrentRegistrationProof,
  revokeManagedActor,
  startAuthService,
  type AuthServiceHandle,
} from "../src/index.js";
import { revokeManagedActorIf } from "../src/ledger.js";
import { openLifecycleRegistry } from "../src/lifecycle-registry.js";
import { ensureRootCredential } from "../src/root-credential.js";
import { startHostedAuthFixture, type HostedAuthAccount, type HostedAuthFixture } from "./_hosted-auth-fixture.js";

const EPOCH = 4;
const REVISION = 9;
const TOMBSTONE_DIR = "managed-revocations";
const TOMBSTONE_KEYS = ["actor", "lifecycleUid", "owner", "revokedAt", "v"];
const UNTYPED_RE = /^agent exchange refused: unknown agent or wrong secret/;
const REFUSAL_KEYS = [
  "actor", "instanceId", "kind", "managerLifecycleUid", "owner", "reason",
  "registrationProof", "requestId", "serveEpoch", "space", "target", "v",
];
const CELLS = [
  "real revoke writes a 0600 create-only tombstone in the ledger dir and validation returns typed refusal revoked",
  "lost ledger file deleted without a tombstone while head is active stays untyped",
  "contradiction with both tombstone and managed row at target lifecycle stays untyped",
  "failed enrollment rollback writes no tombstone and never types a never-enrolled seat as revoked",
  "corrupt, symlinked, or foreign-owner tombstone file stays untyped",
  "tombstone create-only conflict on matching coordinates is idempotent and on mismatched coordinates throws without deleting a live row",
] as const;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const quiet = () => {};

let pass = 0;
let fail = 0;
let unreached = 0;
const ran = new Set<string>();
async function cell(name: (typeof CELLS)[number], fn: () => void | Promise<void>): Promise<void> {
  ran.add(name);
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ FAIL: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

interface ManagerFixture {
  owner: string;
  idpToken: string;
  instanceId: string;
  managerLifecycleUid: string;
  identities: RemoteRetainedAgentValidationRequest["identities"];
}

type Answer = { status: number; body: Record<string, unknown> };

function makeIdentities(): RemoteRetainedAgentValidationRequest["identities"] {
  return {
    supervisor: { id: newIdentity().id },
    executor: { id: newIdentity().id },
    serve: { id: newIdentity().id },
    goalWriter: { id: newIdentity().id },
    sessionLedger: { id: newIdentity().id },
  };
}

function tombstonePath(dir: string, lifecycleUid: string): string {
  return join(dir, TOMBSTONE_DIR, `${lifecycleUid}.json`);
}

function tombstoneFiles(dir: string): string[] {
  const folder = join(dir, TOMBSTONE_DIR);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((name) => name.endsWith(".json")).sort();
}

function writeRawTombstone(dir: string, lifecycleUid: string, raw: string): string {
  const folder = join(dir, TOMBSTONE_DIR);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = tombstonePath(dir, lifecycleUid);
  writeFileSync(file, raw, { mode: 0o600 });
  return file;
}

function assertTombstoneFile(
  dir: string,
  expected: { owner: string; actor: string; lifecycleUid: string },
  secretToExclude: string,
): Record<string, unknown> {
  const file = tombstonePath(dir, expected.lifecycleUid);
  assert.equal(existsSync(file), true, `expected tombstone file ${file} to exist`);
  const st = statSync(file);
  assert.equal(st.isFile(), true, "tombstone must be a regular file");
  assert.equal(st.mode & 0o777, 0o600, "tombstone file must be mode 0600");
  const text = readFileSync(file, "utf8");
  assert.equal(text.includes(secretToExclude), false, "tombstone must hold no secret");
  const parsed = JSON.parse(text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), TOMBSTONE_KEYS, "tombstone must have closed keys");
  assert.equal(parsed.v, 1);
  assert.equal(parsed.owner, expected.owner);
  assert.equal(parsed.actor, expected.actor);
  assert.equal(parsed.lifecycleUid, expected.lifecycleUid);
  assert.equal(typeof parsed.revokedAt, "string");
  assert.ok(!Number.isNaN(Date.parse(parsed.revokedAt as string)), "revokedAt must be an ISO timestamp");
  return parsed;
}

function assertNoSecretLeak(body: Record<string, unknown>, request: RemoteRetainedAgentValidationRequest): void {
  const encoded = JSON.stringify(body);
  assert.equal(encoded.includes(request.actorToken), false, "answer leaked actorToken");
  assert.equal(encoded.includes(request.sentinelCreds), false, "answer leaked sentinelCreds");
}

function assertTypedRefusal(
  answer: Answer,
  request: RemoteRetainedAgentValidationRequest,
  expectedOwner: string,
  expectedReason: "revoked" | "unknown-lifecycle",
): void {
  assert.equal(
    answer.status,
    200,
    `expected HTTP 200 typed refusal (${expectedReason}), got HTTP ${answer.status}: ${JSON.stringify(answer.body.error ?? answer.body)}`,
  );
  assert.deepEqual(Object.keys(answer.body).sort(), REFUSAL_KEYS, "typed refusal must have exact closed keys");
  assert.equal(answer.body.v, 1);
  assert.equal(answer.body.kind, "manager-retained-agent-refusal");
  assert.equal(answer.body.reason, expectedReason);
  assert.equal(answer.body.space, request.space);
  assert.equal(answer.body.owner, expectedOwner);
  assert.equal(answer.body.actor, request.actor);
  assert.equal(answer.body.instanceId, request.instanceId);
  assert.equal(answer.body.managerLifecycleUid, request.managerLifecycleUid);
  assert.equal(answer.body.requestId, request.requestId);
  assert.equal(answer.body.registrationProof, request.registrationProof);
  assert.equal(answer.body.serveEpoch, request.serveEpoch);
  assert.deepEqual(answer.body.target, request.target);
  assertNoSecretLeak(answer.body, request);
}

function assertUntypedRefusal(answer: Answer, request: RemoteRetainedAgentValidationRequest): void {
  assert.equal(answer.status, 403, `expected HTTP 403 untyped refusal, got HTTP ${answer.status}: ${JSON.stringify(answer.body)}`);
  assert.equal(answer.body.kind, undefined, "untyped refusal must carry no result kind");
  assert.equal(answer.body.reason, undefined, "untyped refusal must carry no typed reason");
  assert.equal(typeof answer.body.error, "string", "untyped refusal must carry an error sentence");
  assert.match(answer.body.error as string, UNTYPED_RE);
  assertNoSecretLeak(answer.body, request);
}

function proofFor(acct: HostedAuthAccount, mgr: ManagerFixture): string {
  return remoteManagerCurrentRegistrationProof(acct.auth.account.signingSeed!, mgr.owner, {
    space: acct.space, actor: "cli", instanceId: mgr.instanceId,
    managerLifecycleUid: mgr.managerLifecycleUid, identities: mgr.identities,
  }, { registrationRevision: REVISION, processEpoch: EPOCH });
}

function makeValidationRequest(
  acct: HostedAuthAccount,
  mgr: ManagerFixture,
  target: { owner: string; actor: string; lifecycleUid: string },
  actorToken: string,
): RemoteRetainedAgentValidationRequest {
  return {
    v: 1,
    kind: "manager-retained-agent-validation",
    space: acct.space,
    actor: "cli",
    instanceId: mgr.instanceId,
    managerLifecycleUid: mgr.managerLifecycleUid,
    requestId: `validate${mintLifecycleUid()}`,
    registrationProof: proofFor(acct, mgr),
    serveEpoch: EPOCH,
    identities: mgr.identities,
    target,
    actorToken,
    sentinelCreds: acct.sentinelCreds,
  };
}

async function ask(service: AuthServiceHandle, idpToken: string, request: unknown): Promise<Answer> {
  const response = await fetch(`${service.url}/manager-service-authority`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
    body: JSON.stringify({ idpToken, request }),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

let fx: HostedAuthFixture | undefined;
let idp: ReturnType<typeof createServer> | undefined;
let service1: AuthServiceHandle | undefined;
let service2: AuthServiceHandle | undefined;
let harness1: AuthorityClient | undefined;
let harness2: AuthorityClient | undefined;
let setupFailure: string | undefined;

try {
  fx = await startHostedAuthFixture("revoke-tombstone", 2);
  const acct1 = fx.accounts[0]!;
  const acct2 = fx.accounts[1]!;
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(publicKey), kid: "tombstone-idp", alg: "EdDSA" };
  idp = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  const idpServer = idp;
  await new Promise<void>((resolve) => idpServer.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(idpServer.address() as AddressInfo).port}`;
  const signIn = (sub: string) =>
    new SignJWT({})
      .setProtectedHeader({ alg: "EdDSA", kid: jwk.kid })
      .setSubject(sub)
      .setIssuer(origin)
      .setAudience(origin)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);

  // Both accounts provision full space streams before startAuthService so the contract store
  // responder is live; cell 4 deletes only acct2's DM stream afterwards to force durable rollback.
  for (const acct of [acct1, acct2]) {
    await setupSpaceStreams({ servers: fx.servers, space: acct.space, creds: await mintCreds(acct.auth, newIdentity(), "provisioner") });
    rmSync(join(acct.stateDir, "idp.json"));
    ensurePinnedIdp(acct.stateDir, `${origin}/api/auth`);
  }

  const secret1 = await loadOwnerSecret(acct1.store, acct1.space);
  const secret2 = await loadOwnerSecret(acct2.store, acct2.space);
  assert.ok(secret1 && secret2, "fixture owner secrets must be present");
  const ownerA = deriveOwnerForIdpSubject(secret1, origin, "member-a");
  const ownerB = deriveOwnerForIdpSubject(secret1, origin, "member-b");
  const owner2 = deriveOwnerForIdpSubject(secret2, origin, "member-a");
  for (const [dir, owner] of [[acct1.stateDir, ownerA], [acct1.stateDir, ownerB], [acct2.stateDir, owner2]] as const) {
    grantActor(dir, {
      owner, actor: "cli", scope: ["spawn", "supervise", "role:worker"],
      allowSubscribe: ["general"], allowPublish: ["general"],
    });
  }

  service1 = await startAuthService({
    context: { accountPublicKey: acct1.accountPublicKey, lifecycleUid: "tombstone-1" },
    space: acct1.space, servers: fx.servers, stateDir: acct1.stateDir,
    store: acct1.store, storeIdentity: acct1.store.identity,
  });
  service2 = await startAuthService({
    context: { accountPublicKey: acct2.accountPublicKey, lifecycleUid: "tombstone-2" },
    space: acct2.space, servers: fx.servers, stateDir: acct2.stateDir,
    store: acct2.store, storeIdentity: acct2.store.identity,
    publicFace: { port: 0, trustedProxy: false },
  });

  const tokenA = await signIn("member-a");
  const mgrA: ManagerFixture = {
    owner: ownerA, idpToken: tokenA,
    instanceId: mintLifecycleUid(), managerLifecycleUid: mintLifecycleUid(), identities: makeIdentities(),
  };
  const mgr2: ManagerFixture = {
    owner: owner2, idpToken: tokenA,
    instanceId: mintLifecycleUid(), managerLifecycleUid: mintLifecycleUid(), identities: makeIdentities(),
  };

  harness1 = await openAuthorityClient({
    server: fx.servers, space: acct1.space,
    dataAccount: { pub: acct1.auth.account.pub, signingSeed: acct1.auth.account.signingSeed! },
    label: `harness:${acct1.space}`, grants: () => ({ publish: [">"], subscribe: [">"] }), log: quiet,
  });
  harness2 = await openAuthorityClient({
    server: fx.servers, space: acct2.space,
    dataAccount: { pub: acct2.auth.account.pub, signingSeed: acct2.auth.account.signingSeed! },
    label: `harness:${acct2.space}`, grants: () => ({ publish: [">"], subscribe: [">"] }), log: quiet,
  });
  for (const [h, acct, mgr] of [[harness1, acct1, mgrA], [harness2, acct2, mgr2]] as const) {
    const authKv = await new Kvm(h.nc).open(epAuthBucket(acct.space));
    await authKv.put(epgateKey("manager", mgr.instanceId), encode({
      state: "open", generation: 1, processEpoch: EPOCH, registrationRevision: REVISION,
      nameAuthorityRevision: 0, principal: remoteManagerServePrincipal(mgr.owner, mgr.instanceId),
    }));
  }
  const registry1 = await openLifecycleRegistry(harness1.nc, acct1.space);
  const managerInstance1 = `auth-service:${acct1.space}`;

  const grantSeat1 = (actor: string, lifecycleUid: string) => {
    const token = newActorToken();
    grantManagedActor(acct1.stateDir, {
      owner: ownerA, actor, lifecycleUid, tokenHash: token.tokenHash,
      custody: { kind: "remote-manager", instanceId: mgrA.instanceId },
      scope: ["role:worker"], allowSubscribe: ["general"], allowPublish: ["general"],
      role: "worker", parent: `${ownerA}.cli`,
    });
    return token;
  };

  await cell(CELLS[0], async () => {
    const activeUid = mintLifecycleUid();
    const activeToken = grantSeat1("revoked_active_seat", activeUid);
    await ensureRootCredential(registry1, { owner: ownerA, actor: "revoked_active_seat", lifecycleUid: activeUid, managerInstance: managerInstance1 });
    assert.equal(revokeManagedActor(acct1.stateDir, ownerA, "revoked_active_seat"), true);
    assertTombstoneFile(acct1.stateDir, { owner: ownerA, actor: "revoked_active_seat", lifecycleUid: activeUid }, activeToken.actorToken);
    const activeReq = makeValidationRequest(acct1, mgrA, { owner: ownerA, actor: "revoked_active_seat", lifecycleUid: activeUid }, activeToken.actorToken);
    assertTypedRefusal(await ask(service1!, mgrA.idpToken, activeReq), activeReq, ownerA, "revoked");

    const unactUid = mintLifecycleUid();
    const unactToken = grantSeat1("revoked_unactivated_seat", unactUid);
    const outcome = revokeManagedActorIf(acct1.stateDir, ownerA, "revoked_unactivated_seat", {
      lifecycleUid: unactUid, custody: { kind: "remote-manager", instanceId: mgrA.instanceId },
    });
    assert.equal(outcome, "revoked");
    assertTombstoneFile(acct1.stateDir, { owner: ownerA, actor: "revoked_unactivated_seat", lifecycleUid: unactUid }, unactToken.actorToken);
    const unactReq = makeValidationRequest(acct1, mgrA, { owner: ownerA, actor: "revoked_unactivated_seat", lifecycleUid: unactUid }, unactToken.actorToken);
    assertTypedRefusal(await ask(service1!, mgrA.idpToken, unactReq), unactReq, ownerA, "revoked");
  });

  await cell(CELLS[1], async () => {
    const uid = mintLifecycleUid();
    const token = grantSeat1("lost_row_seat", uid);
    await ensureRootCredential(registry1, { owner: ownerA, actor: "lost_row_seat", lifecycleUid: uid, managerInstance: managerInstance1 });
    rmSync(join(acct1.stateDir, "managed-actors", `${ownerA}.lost_row_seat.json`));
    assert.equal(existsSync(tombstonePath(acct1.stateDir, uid)), false);
    const request = makeValidationRequest(acct1, mgrA, { owner: ownerA, actor: "lost_row_seat", lifecycleUid: uid }, token.actorToken);
    assertUntypedRefusal(await ask(service1!, mgrA.idpToken, request), request);
  });

  await cell(CELLS[2], async () => {
    const uid = mintLifecycleUid();
    grantSeat1("contra_tombstone_seat", uid);
    await ensureRootCredential(registry1, { owner: ownerA, actor: "contra_tombstone_seat", lifecycleUid: uid, managerInstance: managerInstance1 });
    writeRawTombstone(acct1.stateDir, uid, JSON.stringify({
      v: 1, owner: ownerA, actor: "contra_tombstone_seat", lifecycleUid: uid, revokedAt: new Date().toISOString(),
    }));
    const request = makeValidationRequest(acct1, mgrA, { owner: ownerA, actor: "contra_tombstone_seat", lifecycleUid: uid }, newActorToken().actorToken);
    assertUntypedRefusal(await ask(service1!, mgrA.idpToken, request), request);
  });

  await cell(CELLS[3], async () => {
    await (await jetstreamManager(harness2!.nc)).streams.delete(dmStream(acct2.space));
    const token = newActorToken();
    const enrollReq: RemoteManagedAgentEnrollmentRequest = {
      v: 1,
      kind: "manager-managed-agent-enrollment",
      space: acct2.space,
      actor: "cli",
      instanceId: mgr2.instanceId,
      managerLifecycleUid: mgr2.managerLifecycleUid,
      requestId: `enroll${mintLifecycleUid()}`,
      registrationProof: proofFor(acct2, mgr2),
      serveEpoch: EPOCH,
      target: {
        actor: "rollback_seat",
        tokenHash: token.tokenHash,
        role: "worker",
        capabilities: ["role:worker"],
        subscribe: ["general"],
        allowSubscribe: ["general"],
        allowPublish: ["general"],
        eventPayloads: false,
      },
      identities: mgr2.identities,
    };
    const enrollAnswer = await ask(service2!, mgr2.idpToken, enrollReq);
    assert.equal(enrollAnswer.status, 403, `expected failed enrollment, got HTTP ${enrollAnswer.status}: ${JSON.stringify(enrollAnswer.body)}`);
    assert.match(String(enrollAnswer.body.error ?? ""), /stream not found|404/i, "enrollment must fail at durable provisioning after grant write");
    assert.equal(findManagedActor(acct2.stateDir, owner2, "rollback_seat"), undefined, "failed enrollment must roll back its managed row");
    assert.deepEqual(tombstoneFiles(acct2.stateDir), [], "failed enrollment rollback must write no tombstone");
    const validateReq = makeValidationRequest(acct2, mgr2, { owner: owner2, actor: "rollback_seat", lifecycleUid: mintLifecycleUid() }, token.actorToken);
    assertTypedRefusal(await ask(service2!, mgr2.idpToken, validateReq), validateReq, owner2, "unknown-lifecycle");
  });

  await cell(CELLS[4], async () => {
    const corruptUid = mintLifecycleUid();
    writeRawTombstone(acct1.stateDir, corruptUid, "{broken-tombstone");
    const corruptReq = makeValidationRequest(acct1, mgrA, { owner: ownerA, actor: "corrupt_tomb_seat", lifecycleUid: corruptUid }, newActorToken().actorToken);
    assertUntypedRefusal(await ask(service1!, mgrA.idpToken, corruptReq), corruptReq);

    const symlinkUid = mintLifecycleUid();
    const targetFile = join(acct1.stateDir, "tombstone-symlink-target.json");
    writeFileSync(targetFile, JSON.stringify({
      v: 1, owner: ownerA, actor: "symlink_tomb_seat", lifecycleUid: symlinkUid, revokedAt: new Date().toISOString(),
    }), { mode: 0o600 });
    mkdirSync(join(acct1.stateDir, TOMBSTONE_DIR), { recursive: true, mode: 0o700 });
    symlinkSync(targetFile, tombstonePath(acct1.stateDir, symlinkUid));
    const symlinkReq = makeValidationRequest(acct1, mgrA, { owner: ownerA, actor: "symlink_tomb_seat", lifecycleUid: symlinkUid }, newActorToken().actorToken);
    assertUntypedRefusal(await ask(service1!, mgrA.idpToken, symlinkReq), symlinkReq);

    const foreignUid = mintLifecycleUid();
    writeRawTombstone(acct1.stateDir, foreignUid, JSON.stringify({
      v: 1, owner: ownerB, actor: "foreign_tomb_seat", lifecycleUid: foreignUid, revokedAt: new Date().toISOString(),
    }));
    const foreignReq = makeValidationRequest(acct1, mgrA, { owner: ownerA, actor: "foreign_tomb_seat", lifecycleUid: foreignUid }, newActorToken().actorToken);
    assertUntypedRefusal(await ask(service1!, mgrA.idpToken, foreignReq), foreignReq);
  });

  await cell(CELLS[5], async () => {
    const idemUid = mintLifecycleUid();
    grantSeat1("idem_tomb_seat", idemUid);
    const originalAt = "2026-01-01T00:00:00.000Z";
    writeRawTombstone(acct1.stateDir, idemUid, JSON.stringify({
      v: 1, owner: ownerA, actor: "idem_tomb_seat", lifecycleUid: idemUid, revokedAt: originalAt,
    }));
    assert.equal(revokeManagedActor(acct1.stateDir, ownerA, "idem_tomb_seat"), true);
    assert.equal(findManagedActor(acct1.stateDir, ownerA, "idem_tomb_seat"), undefined);
    const kept = JSON.parse(readFileSync(tombstonePath(acct1.stateDir, idemUid), "utf8")) as { revokedAt?: string };
    assert.equal(kept.revokedAt, originalAt, "matching tombstone must not be overwritten");

    const conflictUid = mintLifecycleUid();
    grantSeat1("conflict_tomb_seat", conflictUid);
    writeRawTombstone(acct1.stateDir, conflictUid, JSON.stringify({
      v: 1, owner: ownerA, actor: "other_actor", lifecycleUid: conflictUid, revokedAt: originalAt,
    }));
    assert.throws(
      () => revokeManagedActor(acct1.stateDir, ownerA, "conflict_tomb_seat"),
      /tombstone|already exists|mismatch/i,
      "expected revokeManagedActor to refuse a conflicting tombstone without deleting the live row",
    );
    assert.equal(findManagedActor(acct1.stateDir, ownerA, "conflict_tomb_seat")?.lifecycleUid, conflictUid, "live row must remain intact after conflicting tombstone");
  });
} catch (e) {
  setupFailure = e instanceof Error ? (e.message.split("\n")[0] ?? e.message) : String(e);
  for (const name of CELLS) {
    if (!ran.has(name)) {
      unreached++;
      console.log(`  - NOT REACHED: ${name} (fixture setup failed: ${setupFailure})`);
    }
  }
} finally {
  try {
    try { await harness1?.close(); } finally {
      try { await harness2?.close(); } finally {
        try { await service1?.close(); } finally { await service2?.close(); }
      }
    }
  } finally {
    idp?.close();
    await fx?.close();
  }
}

console.log(`revoke tombstone: ${pass} passed, ${fail} failed${unreached ? `, ${unreached} not reached` : ""}`);
emitSentinel({ passed: pass, failed: fail });
if (setupFailure !== undefined || fail > 0 || pass !== CELLS.length) process.exit(1);
