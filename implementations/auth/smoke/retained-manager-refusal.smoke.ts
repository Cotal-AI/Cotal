/**
 * Typed refusal cells for remote retained-agent validation over the real auth service HTTP route
 * (`POST /manager-service-authority`), real NATS JetStream lifecycle registry, and real file ledger.
 *
 * Covers all four wire values (revoked, retired, superseded, unknown-lifecycle) plus untyped
 * invariants (lost ledger row with active head, retiring head, contradictions, token mismatch,
 * failed registry read, and foreign owner).
 *
 * Run: pnpm smoke:retained-manager-refusal:auth   (needs nats-server on PATH)
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Kvm } from "@nats-io/kv";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  epAuthBucket,
  epgateKey,
  lifecycleHeadKey,
  managedRetirementOpId,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  openRecordsBucket,
  remoteManagerServePrincipal,
  setupSpaceStreams,
  type LifecycleMapping,
  type RemoteRetainedAgentValidationRequest,
} from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { openAuthorityClient, type AuthorityClient } from "../src/authority-client.js";
import {
  deriveOwnerForIdpSubject,
  ensurePinnedIdp,
  grantActor,
  grantManagedActor,
  loadOwnerSecret,
  newActorToken,
  remoteManagerCurrentRegistrationProof,
  revokeManagedActor,
  startAuthService,
  type AuthServiceHandle,
} from "../src/index.js";
import { openLifecycleRegistry } from "../src/lifecycle-registry.js";
import { ensureRootCredential } from "../src/root-credential.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const EPOCH = 4;
const REVISION = 9;
const UNTYPED_RE = /^agent exchange refused: unknown agent or wrong secret/;
const REFUSAL_KEYS = [
  "actor", "instanceId", "kind", "managerLifecycleUid", "owner", "reason",
  "registrationProof", "requestId", "serveEpoch", "space", "target", "v",
];
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const quiet = () => {};

let pass = 0;
let fail = 0;
async function cell(name: string, fn: () => void | Promise<void>): Promise<void> {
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

function assertNoSecretLeak(body: Record<string, unknown>, request: RemoteRetainedAgentValidationRequest): void {
  const encoded = JSON.stringify(body);
  assert.equal(encoded.includes(request.actorToken), false, "answer leaked actorToken");
  assert.equal(encoded.includes(request.sentinelCreds), false, "answer leaked sentinelCreds");
}

function assertTypedRefusal(
  answer: Answer,
  request: RemoteRetainedAgentValidationRequest,
  expectedOwner: string,
  expectedReason: "revoked" | "retired" | "superseded" | "unknown-lifecycle",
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

const fx = await startHostedAuthFixture("retained-refusal", 1);
const acct = fx.accounts[0]!;
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "retained-refusal-idp", alg: "EdDSA" };
const idp = createServer((_req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
const signIn = (sub: string) =>
  new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: jwk.kid })
    .setSubject(sub)
    .setIssuer(origin)
    .setAudience(origin)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(privateKey);

let service: AuthServiceHandle | undefined;
let harness: AuthorityClient | undefined;

try {
  await setupSpaceStreams({ servers: fx.servers, space: acct.space, creds: await mintCreds(acct.auth, newIdentity(), "provisioner") });
  rmSync(join(acct.stateDir, "idp.json"));
  ensurePinnedIdp(acct.stateDir, `${origin}/api/auth`);
  const ownerSecret = await loadOwnerSecret(acct.store, acct.space);
  assert.ok(ownerSecret, "fixture owner secret must be present");
  const ownerA = deriveOwnerForIdpSubject(ownerSecret, origin, "member-a");
  const ownerB = deriveOwnerForIdpSubject(ownerSecret, origin, "member-b");
  assert.notEqual(ownerA, ownerB);
  for (const owner of [ownerA, ownerB]) {
    grantActor(acct.stateDir, {
      owner, actor: "cli", scope: ["spawn", "supervise", "role:worker"],
      allowSubscribe: ["general"], allowPublish: ["general"],
    });
  }
  service = await startAuthService({
    context: { accountPublicKey: acct.accountPublicKey, lifecycleUid: "retained-refusal-0" },
    space: acct.space, servers: fx.servers, stateDir: acct.stateDir,
    store: acct.store, storeIdentity: acct.store.identity,
  });

  const mgrA: ManagerFixture = {
    owner: ownerA, idpToken: await signIn("member-a"),
    instanceId: mintLifecycleUid(), managerLifecycleUid: mintLifecycleUid(), identities: makeIdentities(),
  };
  const mgrB: ManagerFixture = {
    owner: ownerB, idpToken: await signIn("member-b"),
    instanceId: mintLifecycleUid(), managerLifecycleUid: mintLifecycleUid(), identities: makeIdentities(),
  };

  harness = await openAuthorityClient({
    server: fx.servers, space: acct.space,
    dataAccount: { pub: acct.auth.account.pub, signingSeed: acct.auth.account.signingSeed! },
    label: `harness:${acct.space}`, grants: () => ({ publish: [">"], subscribe: [">"] }), log: quiet,
  });
  const authKv = await new Kvm(harness.nc).open(epAuthBucket(acct.space));
  const recordsKv = await openRecordsBucket(harness.nc, acct.space);
  const registry = await openLifecycleRegistry(harness.nc, acct.space);
  for (const mgr of [mgrA, mgrB]) {
    await authKv.put(epgateKey("manager", mgr.instanceId), encode({
      state: "open", generation: 1, processEpoch: EPOCH, registrationRevision: REVISION,
      nameAuthorityRevision: 0, principal: remoteManagerServePrincipal(mgr.owner, mgr.instanceId),
    }));
  }

  const makeRequest = (
    mgr: ManagerFixture,
    target: { owner: string; actor: string; lifecycleUid: string },
    actorToken: string,
  ): RemoteRetainedAgentValidationRequest => ({
    v: 1,
    kind: "manager-retained-agent-validation",
    space: acct.space,
    actor: "cli",
    instanceId: mgr.instanceId,
    managerLifecycleUid: mgr.managerLifecycleUid,
    requestId: `validate${mintLifecycleUid()}`,
    registrationProof: remoteManagerCurrentRegistrationProof(acct.auth.account.signingSeed!, mgr.owner, {
      space: acct.space, actor: "cli", instanceId: mgr.instanceId,
      managerLifecycleUid: mgr.managerLifecycleUid, identities: mgr.identities,
    }, { registrationRevision: REVISION, processEpoch: EPOCH }),
    serveEpoch: EPOCH,
    identities: mgr.identities,
    target,
    actorToken,
    sentinelCreds: acct.sentinelCreds,
  });

  const ask = async (idpToken: string, request: RemoteRetainedAgentValidationRequest): Promise<Answer> => {
    const response = await fetch(`${service!.url}/manager-service-authority`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` },
      body: JSON.stringify({ idpToken, request }),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  const grantSeat = (actor: string, lifecycleUid: string) => {
    const token = newActorToken();
    grantManagedActor(acct.stateDir, {
      owner: ownerA, actor, lifecycleUid, tokenHash: token.tokenHash,
      custody: { kind: "remote-manager", instanceId: mgrA.instanceId },
      scope: ["role:worker"], allowSubscribe: ["general"], allowPublish: ["general"],
      role: "worker", parent: `${ownerA}.cli`,
    });
    return token;
  };
  const managerInstance = `auth-service:${acct.space}`;

  const activeUid = mintLifecycleUid();
  const activeToken = grantSeat("active_seat", activeUid);
  await ensureRootCredential(registry, { owner: ownerA, actor: "active_seat", lifecycleUid: activeUid, managerInstance });

  await cell("active managed seat with matching secrets returns the v1 authority shape", async () => {
    const request = makeRequest(mgrA, { owner: ownerA, actor: "active_seat", lifecycleUid: activeUid }, activeToken.actorToken);
    const answer = await ask(mgrA.idpToken, request);
    assert.equal(answer.status, 200, `expected HTTP 200, got HTTP ${answer.status}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.kind, "manager-retained-agent-validation");
    assert.equal((answer.body.authority as { lifecycleUid?: unknown } | undefined)?.lifecycleUid, activeUid);
    assertNoSecretLeak(answer.body, request);
  });

  const retiredUid = mintLifecycleUid();
  const retiredHead: LifecycleMapping = {
    owner: ownerA, actor: "retired_seat", lifecycleUid: retiredUid, managerInstance, processEpoch: 1, state: "retired",
  };
  await recordsKv.create(lifecycleHeadKey(ownerA, "retired_seat"), encode(retiredHead));

  await cell("retired lifecycle returns typed refusal retired", async () => {
    const request = makeRequest(mgrA, { owner: ownerA, actor: "retired_seat", lifecycleUid: retiredUid }, newActorToken().actorToken);
    assertTypedRefusal(await ask(mgrA.idpToken, request), request, ownerA, "retired");
  });

  await cell("ledger row at a different lifecycle returns typed refusal superseded", async () => {
    const staleUid = mintLifecycleUid();
    const successorUid = mintLifecycleUid();
    grantSeat("superseded_seat", successorUid);
    await ensureRootCredential(registry, { owner: ownerA, actor: "superseded_seat", lifecycleUid: successorUid, managerInstance });
    const request = makeRequest(mgrA, { owner: ownerA, actor: "superseded_seat", lifecycleUid: staleUid }, newActorToken().actorToken);
    assertTypedRefusal(await ask(mgrA.idpToken, request), request, ownerA, "superseded");
  });

  await cell("absent registry mapping and absent ledger row returns typed refusal unknown-lifecycle", async () => {
    const request = makeRequest(mgrA, { owner: ownerA, actor: "unknown_seat", lifecycleUid: mintLifecycleUid() }, newActorToken().actorToken);
    assertTypedRefusal(await ask(mgrA.idpToken, request), request, ownerA, "unknown-lifecycle");
  });

  await cell("active head with no managed ledger row stays untyped", async () => {
    const uid = mintLifecycleUid();
    const token = grantSeat("active_no_row_seat", uid);
    await ensureRootCredential(registry, { owner: ownerA, actor: "active_no_row_seat", lifecycleUid: uid, managerInstance });
    rmSync(join(acct.stateDir, "managed-actors", `${ownerA}.active_no_row_seat.json`));
    const request = makeRequest(mgrA, { owner: ownerA, actor: "active_no_row_seat", lifecycleUid: uid }, token.actorToken);
    assertUntypedRefusal(await ask(mgrA.idpToken, request), request);
  });

  await cell("retiring head with no managed ledger row stays untyped", async () => {
    const uid = mintLifecycleUid();
    const retiringHead: LifecycleMapping = {
      owner: ownerA, actor: "retiring_seat", lifecycleUid: uid, managerInstance, processEpoch: 1,
      state: "retiring", op: { kind: "retirement", opId: managedRetirementOpId(uid) },
    };
    await recordsKv.create(lifecycleHeadKey(ownerA, "retiring_seat"), encode(retiringHead));
    const request = makeRequest(mgrA, { owner: ownerA, actor: "retiring_seat", lifecycleUid: uid }, newActorToken().actorToken);
    assertUntypedRefusal(await ask(mgrA.idpToken, request), request);
  });

  await cell("contradiction between registry and ledger row at target lifecycle stays untyped", async () => {
    const missingUid = mintLifecycleUid();
    grantSeat("contra_missing_seat", missingUid);
    const missingReq = makeRequest(mgrA, { owner: ownerA, actor: "contra_missing_seat", lifecycleUid: missingUid }, newActorToken().actorToken);
    assertUntypedRefusal(await ask(mgrA.idpToken, missingReq), missingReq);

    const retiredContraUid = mintLifecycleUid();
    grantSeat("contra_retired_seat", retiredContraUid);
    const retiredContraHead: LifecycleMapping = {
      owner: ownerA, actor: "contra_retired_seat", lifecycleUid: retiredContraUid, managerInstance, processEpoch: 1, state: "retired",
    };
    await recordsKv.create(lifecycleHeadKey(ownerA, "contra_retired_seat"), encode(retiredContraHead));
    const retiredReq = makeRequest(mgrA, { owner: ownerA, actor: "contra_retired_seat", lifecycleUid: retiredContraUid }, newActorToken().actorToken);
    assertUntypedRefusal(await ask(mgrA.idpToken, retiredReq), retiredReq);
  });

  await cell("token mismatch at the target lifecycle stays untyped", async () => {
    const request = makeRequest(mgrA, { owner: ownerA, actor: "active_seat", lifecycleUid: activeUid }, newActorToken().actorToken);
    assertUntypedRefusal(await ask(mgrA.idpToken, request), request);
  });

  await cell("failed registry read stays untyped", async () => {
    await recordsKv.put(lifecycleHeadKey(ownerA, "fault_seat"), new TextEncoder().encode("{broken-head"));
    const request = makeRequest(mgrA, { owner: ownerA, actor: "fault_seat", lifecycleUid: mintLifecycleUid() }, newActorToken().actorToken);
    assertUntypedRefusal(await ask(mgrA.idpToken, request), request);
  });

  await cell("a Manager of another owner is refused as today", async () => {
    const request = makeRequest(mgrB, { owner: ownerA, actor: "retired_seat", lifecycleUid: retiredUid }, newActorToken().actorToken);
    const answer = await ask(mgrB.idpToken, request);
    assert.equal(answer.status, 403, `expected HTTP 403 foreign-owner refusal, got HTTP ${answer.status}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.kind, undefined);
    assert.equal(answer.body.reason, undefined);
    assert.match(String(answer.body.error ?? ""), /may target only its authenticated owner/);
    assertNoSecretLeak(answer.body, request);
  });

  await cell("revoked lifecycle with no managed ledger row returns typed refusal revoked", async () => {
    const uid = mintLifecycleUid();
    const token = grantSeat("revoked_seat", uid);
    await ensureRootCredential(registry, { owner: ownerA, actor: "revoked_seat", lifecycleUid: uid, managerInstance });
    assert.equal(revokeManagedActor(acct.stateDir, ownerA, "revoked_seat"), true);
    const request = makeRequest(mgrA, { owner: ownerA, actor: "revoked_seat", lifecycleUid: uid }, token.actorToken);
    assertTypedRefusal(await ask(mgrA.idpToken, request), request, ownerA, "revoked");
  });
} finally {
  try {
    try { await harness?.close(); } finally { await service?.close(); }
  } finally {
    idp.close();
    await fx.close();
  }
}

console.log(`retained manager refusal: ${pass} passed, ${fail} failed`);
emitSentinel({ passed: pass, failed: fail });
if (fail > 0 || pass !== 11) process.exit(1);
