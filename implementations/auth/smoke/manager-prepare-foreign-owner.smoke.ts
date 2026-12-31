/** Prepare for a manager instance another member already holds refuses before signing (broker-free). */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EpEnvelopeError, createSpaceAuth, epgateKey, mintLifecycleUid, newIdentity, remoteManagerServePrincipal, serveIssuanceGateKv, type RemoteManagerAuthorityMaterial, type RemoteManagerAuthorityRequest } from "@cotal-ai/core";
import { workspaceSecretStore } from "@cotal-ai/workspace";
import { grantActor } from "../src/ledger.js";
import { remoteManagerCurrentRegistrationProof } from "../src/retained-manager-validation.js";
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
const ownerA = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const ownerB = "u_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const instanceId = mintLifecycleUid();
const standing = ["supervisor", "executor"] as const;

const prepareFor = (id: string): RemoteManagerAuthorityRequest => ({
  v: 1, kind: "manager-service-authority", operation: "prepare", space, actor, instanceId: id,
  managerLifecycleUid: mintLifecycleUid(), requestId: `req${mintLifecycleUid()}`,
  identities: {
    supervisor: { id: newIdentity().id }, executor: { id: newIdentity().id }, serve: { id: newIdentity().id },
    goalWriter: { id: newIdentity().id }, sessionLedger: { id: newIdentity().id },
  },
});

function assertStandingPair(material: RemoteManagerAuthorityMaterial) {
  assert.deepEqual(Object.keys(material.credentials), [...standing]);
  for (const name of standing) {
    const credential = material.credentials[name];
    assert.equal(typeof credential?.jwt, "string", `${name} credential is not a string`);
    assert.ok(credential!.jwt.length > 0, `${name} credential is empty`);
    assert.equal(typeof credential!.exp, "number", `${name} expiry is not a number`);
  }
}

async function run(dir: string): Promise<void> {
  for (const owner of [ownerA, ownerB]) grantActor(dir, { owner, actor, scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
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
  const call = (owner: string, candidate: RemoteManagerAuthorityRequest) =>
    dispatchManagerAuthorityRequest(dispatchCtx, owner, { request: candidate }) as Promise<RemoteManagerAuthorityMaterial>;
  const key = epgateKey("manager", instanceId);
  const snapshot = () => { const row = rows.get(key); return row && { revision: row.revision, bytes: Buffer.from(row.value) }; };

  const requestA = prepareFor(instanceId);
  let afterSecond: ReturnType<typeof snapshot>;

  await cell("A prepares its own new instance: accepted, and the gate records A as principal", async () => {
    assert.equal(await observeManagerGate(instanceId), null);
    assertStandingPair(await call(ownerA, requestA));
    const gate = await observeManagerGate(instanceId);
    assert.equal(gate?.state, "open");
    assert.equal(gate?.principal, remoteManagerServePrincipal(ownerA, instanceId));
  });

  await cell("A prepares the same instance again: accepted", async () => {
    assertStandingPair(await call(ownerA, requestA));
    afterSecond = snapshot();
    assert.ok(afterSecond, "A's gate row is missing after the second prepare");
  });

  await cell("B, signed in to the same space, prepares A's instance: refused before anything is signed", async () => {
    const signedBefore = signings;
    let issued: string[] = [];
    let refusal: unknown;
    try { issued = Object.keys((await call(ownerB, prepareFor(instanceId))).credentials); } catch (e) { refusal = e; }
    assert.equal(issued.length, 0, `prepare by a second member for another member's manager instance issued credentials: ${issued.join(",")}`);
    assert.equal(signings, signedBefore, "prepare by a second member for another member's manager instance reached signing");
    assert.ok(refusal instanceof EpEnvelopeError && refusal.code === "permission-denied" && /not serve principal/.test(refusal.message),
      `expected an EpEnvelopeError permission-denied "not serve principal", got ${refusal instanceof EpEnvelopeError ? `${refusal.code}: ${refusal.message}` : typeof refusal}`);
  });

  await cell("after B's attempt A's gate row is unchanged and A's own renewal still succeeds", async () => {
    const now = snapshot();
    assert.ok(now && afterSecond && now.revision === afterSecond.revision && now.bytes.equals(afterSecond.bytes), "A's gate row changed after B's attempt");
    assert.deepEqual([...rows.keys()], [key]);
    const gate = await observeManagerGate(instanceId);
    assert.ok(gate, "A's gate is gone");
    const registrationProof = remoteManagerCurrentRegistrationProof(dataAccount.signingSeed, ownerA, requestA,
      { registrationRevision: gate.registrationRevision, processEpoch: gate.processEpoch });
    assertStandingPair(await call(ownerA, { ...requestA, operation: "renew", registrationProof }));
  });
}

const dir = mkdtempSync(join(tmpdir(), "manager-prepare-foreign-owner-"));
try { await run(dir); }
finally { rmSync(dir, { recursive: true, force: true }); }

console.log(`\nmanager-prepare-foreign-owner: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
