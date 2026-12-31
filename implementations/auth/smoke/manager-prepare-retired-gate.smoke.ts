/** Prepare on the caller's own retired manager gate refuses before signing (broker-free). */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EpEnvelopeError, createSpaceAuth, epgateKey, managedRetirementOpId, mintLifecycleUid, newIdentity, remoteManagerServePrincipal, serveIssuanceGateKv, type RemoteManagerAuthorityMaterial, type RemoteManagerAuthorityRequest } from "@cotal-ai/core";
import { workspaceSecretStore } from "@cotal-ai/workspace";
import { grantActor } from "../src/ledger.js";
import { dispatchManagerAuthorityRequest } from "../src/service.js";
import { managerIssuanceAuthority, type ManagerIssuanceDeps } from "../src/service-manager-issuance.js";

let pass = 0;
let fail = 0;
async function cell(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ FAIL: ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const space = "demo";
const actor = "cli";
const owner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const ownerB = "u_bbbbbbbbbbbbbbbbbbbbbbbbbb";

const prepareFor = (id: string): RemoteManagerAuthorityRequest => ({
  v: 1, kind: "manager-service-authority", operation: "prepare", space, actor, instanceId: id,
  managerLifecycleUid: mintLifecycleUid(), requestId: `req${mintLifecycleUid()}`,
  identities: {
    supervisor: { id: newIdentity().id }, executor: { id: newIdentity().id }, serve: { id: newIdentity().id },
    goalWriter: { id: newIdentity().id }, sessionLedger: { id: newIdentity().id },
  },
});

/** Name and length of each credential, never its content. */
const shape = (material: RemoteManagerAuthorityMaterial) =>
  Object.entries(material.credentials).map(([name, c]) => `${name}/${c?.jwt.length ?? 0}`).join(",");

async function run(dir: string): Promise<void> {
  grantActor(dir, { owner, actor, scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
  const auth = await createSpaceAuth(space);
  const dataAccount = { pub: auth.account.pub, signingSeed: auth.account.signingSeed };
  const rows = new Map<string, { operation: "PUT"; revision: number; value: Uint8Array; created: Date }>();
  const kv = {
    get: async (key: string) => rows.get(key) ?? null,
    put: async (key: string, value: Uint8Array, { previousSeq }: { previousSeq: number }) => {
      assert.equal(previousSeq, 0);
      assert.equal(rows.has(key), false);
      rows.set(key, { operation: "PUT", revision: 1, value, created: new Date() });
      return 1;
    },
  } as ManagerIssuanceDeps["authKv"];
  const managerIssuanceGate = (id: string) => serveIssuanceGateKv(kv, space, { endpoint: "manager", instanceId: id });
  const observeManagerGate = async (id: string) => managerIssuanceGate(id).observe();
  const unreachable = () => { throw new Error("unexpected authority dependency"); };
  let signings = 0;
  const { issueManagerServiceAuthority } = managerIssuanceAuthority({
    server: "", space, dataAccount, log: unreachable, standingTtl: 600, remoteIssuer: {} as never, scanner: {} as never,
    authKv: kv, recordManagerKeys: async () => {}, managerIssuanceGate, observeManagerGate, observeLegacyManagerGate: observeManagerGate,
    registeredManagerCluster: unreachable, refuseIfFenced: () => {}, issuerAuth: () => { signings++; return auth; },
    composedSourceIsLive: unreachable, readRunCredentialAdmission: unreachable, recordRunCaller: unreachable, onConnection: undefined,
  });
  const dispatchCtx = {
    space, dir, secrets: workspaceSecretStore(dir), managerServiceAuthority: issueManagerServiceAuthority,
    maintainRemoteManager: unreachable, validateRetainedAgent: unreachable, enrollManagedAgent: unreachable,
    prepareManagedAgentRetirement: unreachable, scanManagerGoalIndex: unreachable, authorizeManagerAdmin: unreachable,
    authorizeManagerSkills: unreachable,
    authorizeManagerParticipation: undefined, admitManagerRun: unreachable, submitManagerRun: undefined,
    issueManagerRunAttempt: unreachable, revokeManagerRun: undefined, cancelManagerRun: undefined,
  };
  const call = (candidate: RemoteManagerAuthorityRequest) =>
    dispatchManagerAuthorityRequest(dispatchCtx, owner, { request: candidate }) as Promise<RemoteManagerAuthorityMaterial>;
  const snapshot = (key: string) => { const row = rows.get(key); return row && { revision: row.revision, bytes: Buffer.from(row.value) }; };
  const store = (key: string, row: unknown, revision: number) =>
    rows.set(key, { operation: "PUT", revision, value: new TextEncoder().encode(JSON.stringify(row)), created: new Date() });

  async function assertPrepareRefused(request: RemoteManagerAuthorityRequest, who: string, code: string) {
    const key = epgateKey("manager", request.instanceId);
    const before = snapshot(key);
    const signedBefore = signings;
    let issued = "";
    let refusal: unknown;
    try { issued = shape(await call(request)); } catch (e) { refusal = e; }
    assert.equal(issued, "", `prepare on ${who} issued credentials: ${issued}`);
    assert.equal(signings, signedBefore, `prepare on ${who} reached signing`);
    assert.ok(refusal instanceof EpEnvelopeError && refusal.code === code,
      `expected an EpEnvelopeError with code ${code}, got ${refusal instanceof EpEnvelopeError ? refusal.code : typeof refusal}`);
    const after = snapshot(key);
    assert.ok(before && after && after.revision === before.revision && after.bytes.equals(before.bytes), `the gate row of ${who} changed`);
    return refusal;
  }

  const openId = mintLifecycleUid();
  const openRequest = prepareFor(openId);
  await cell("control: A prepares a new instance, then again on its own open gate: accepted both times, supervisor and executor only", async () => {
    for (const round of [1, 2]) {
      const material = await call(openRequest);
      assert.deepEqual(Object.keys(material.credentials), ["supervisor", "executor"], `round ${round}`);
      for (const c of Object.values(material.credentials)) assert.ok(c && c.jwt.length > 0, `round ${round}: empty credential`);
      console.log(`    round ${round} issued ${shape(material)}`);
    }
    assert.equal((await observeManagerGate(openId))?.state, "open");
  });

  // The open-or-frozen branch of endPlatformSupervisor, seeded by hand: that function opens a real
  // issuer session before it writes, which a broker-free cell cannot offer. The row is the one that
  // branch writes: the existing row with state "retired" and a retirement op.
  const retiredFromOpen = mintLifecycleUid();
  const retiredFromOpenRequest = prepareFor(retiredFromOpen);
  await cell("an open gate of A ended the way endPlatformSupervisor ends an existing gate: A's prepare is refused with failed-precondition before anything is signed", async () => {
    await call(retiredFromOpenRequest);
    const key = epgateKey("manager", retiredFromOpen);
    const { op: _op, ...rest } = JSON.parse(Buffer.from(rows.get(key)!.value).toString("utf8")) as Record<string, unknown>;
    void _op;
    store(key, { ...rest, state: "retired", op: { opId: managedRetirementOpId(retiredFromOpenRequest.managerLifecycleUid), kind: "retirement" } }, 2);
    assert.equal((await observeManagerGate(retiredFromOpen))?.state, "retired");
    await assertPrepareRefused(prepareFor(retiredFromOpen), "A's gate retired from open", "failed-precondition");
  });

  // The absent-gate branch of endPlatformSupervisor (no gate yet: create it retired), seeded by hand
  // for the same reason.
  const bornRetired = mintLifecycleUid();
  const bornRetiredRequest = prepareFor(bornRetired);
  await cell("a gate created retired before any prepare, as the absent-gate branch of endPlatformSupervisor does: A's prepare is refused with failed-precondition before anything is signed", async () => {
    store(epgateKey("manager", bornRetired), {
      state: "retired", generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0,
      principal: remoteManagerServePrincipal(owner, bornRetired),
      op: { opId: managedRetirementOpId(bornRetiredRequest.managerLifecycleUid), kind: "retirement" },
    }, 1);
    assert.equal((await observeManagerGate(bornRetired))?.state, "retired");
    await assertPrepareRefused(bornRetiredRequest, "A's gate created retired", "failed-precondition");
  });

  const foreignRetired = mintLifecycleUid();
  await cell("a retired gate of another member: A's prepare answers permission-denied naming the gate's owner, and never says retired", async () => {
    store(epgateKey("manager", foreignRetired), {
      state: "retired", generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0,
      principal: remoteManagerServePrincipal(ownerB, foreignRetired),
      op: { opId: managedRetirementOpId(mintLifecycleUid()), kind: "retirement" },
    }, 1);
    assert.equal((await observeManagerGate(foreignRetired))?.state, "retired");
    const refusal = await assertPrepareRefused(prepareFor(foreignRetired), "another member's retired gate", "permission-denied") as EpEnvelopeError;
    assert.match(refusal.message, /gate belongs to/);
    assert.doesNotMatch(refusal.message, /retired/, "the refusal reveals the retired state to a non-owner");
  });

  const frozenId = mintLifecycleUid();
  await cell("A's own frozen gate: prepare still resumes it and issues supervisor and executor only", async () => {
    await call(prepareFor(frozenId));
    const key = epgateKey("manager", frozenId);
    store(key, { ...JSON.parse(Buffer.from(rows.get(key)!.value).toString("utf8")), state: "frozen", op: { opId: mintLifecycleUid(), kind: "registration" } }, 2);
    assert.equal((await observeManagerGate(frozenId))?.state, "frozen");
    const before = snapshot(key);
    const material = await call(prepareFor(frozenId));
    assert.deepEqual(Object.keys(material.credentials), ["supervisor", "executor"]);
    for (const c of Object.values(material.credentials)) assert.ok(c && c.jwt.length > 0, "empty credential");
    console.log(`    frozen gate issued ${shape(material)}`);
    const after = snapshot(key);
    assert.ok(before && after && after.revision === before.revision && after.bytes.equals(before.bytes), "prepare changed the frozen gate row");
  });
}

const dir = mkdtempSync(join(tmpdir(), "manager-prepare-retired-gate-"));
try { await run(dir); }
finally { rmSync(dir, { recursive: true, force: true }); }

console.log(`\nmanager-prepare-retired-gate: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
