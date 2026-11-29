import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { contractDigest, managedRuntimeKey, mintLifecycleUid, parseRemoteDelegatedRecoveryRequest, rawDigest, type DelegatedRecoveryRecord, type DelegatedRecoveryScanBinding, type RemoteDelegatedRecoveryRequest } from "@cotal-ai/core";
import type { ManagerOptions } from "../dist/index.js";

type Remote = NonNullable<ManagerOptions["remoteAuthority"]>;
type HostRow = DelegatedRecoveryRecord & { tokenDigest: string; sentinelDigest: string; claim?: { id: string; epoch: number }; settledEpoch?: number; lastHeld?: DelegatedRecoveryRecord["reasonCode"] };
const hash = (value: unknown) => contractDigest(value).slice("sha256:".length);
export const hashExecution = (pid: number, birth: string) => rawDigest(`${pid}:${birth}`).slice("sha256:".length);
const path = (root: string, name: string) => join(root, `${name}.host.json`);
export function hostRow(root: string, name: string): HostRow {
  return JSON.parse(readFileSync(path(root, name), "utf8"));
}
export function saveHostRow(root: string, row: HostRow) {
  writeFileSync(path(root, row.target.actor), JSON.stringify(row), { mode: 0o600 });
}
export function observeCreate(root: string, name: string, executionIdentityDigest: string) {
  const row = hostRow(root, name);
  assert.equal(row.phase, "prepared", "the provider call must follow host confirmation");
  saveHostRow(root, { ...row, phase: "eligible", startedAt: new Date().toISOString(), executionIdentityDigest, recoveryRevision: row.recoveryRevision + 1 });
}
function wireRow({ tokenDigest: _token, sentinelDigest: _sentinel, claim: _claim, settledEpoch: _settled, lastHeld: _held, ...row }: HostRow): DelegatedRecoveryRecord {
  return row;
}

export function composeRestartHost(root: string, space: string, intents: Record<string, string>, remote: Remote, registrationProof: string, { badClaim, slowScan }: { badClaim?: string; slowScan?: boolean }) {
  const epoch = remote.serveGrant.epoch, revision = remote.serveGrant.registrationRevision;
  const accountPublicKey = remote.accountPublicKey!;
  let scan: { binding: DelegatedRecoveryScanBinding; records: DelegatedRecoveryRecord[] } | undefined;
  let open = false;
  remote.executeDelegatedUserIntent = async ({ intentId, operation, target, recoveryPlan }) => {
    assert.equal(operation, "launch");
    assert.equal(intentId, intents[target.actor]);
    assert(open, "the host keeps launch consumption closed until finish");
    assert(!existsSync(path(root, target.actor)), "consume the admitted intent once");
    assert("tokenHash" in target);
    assert(recoveryPlan);
    // Stock enrollment supplies the real disposable ledger, credentials and UID behind the fixture host.
    const material = await remote.enrollManagedAgent!({ target });
    const { owner, actor, lifecycleUid } = material, child = { owner, actor, lifecycleUid };
    const parent = `${owner}.cli`;
    const authority = { ...child, scope: [], allowSubscribe: material.allowSubscribe, allowPublish: material.allowPublish, parent };
    const descriptor = { v: 1 as const, intentId, target: child, runtimeKey: managedRuntimeKey({ space, ...child }),
      origin: { space, accountPublicKey, managerInstanceId: remote.instanceId, managerLifecycleUid: remote.lifecycleUid,
        assignmentRevision: 1, enrollmentRegistrationRevision: revision, enrollmentRegistrationDigest: registrationProof.slice("sha256:".length), enrollmentServeEpoch: epoch, intentId, target: child },
      runtimeKind: recoveryPlan.runtimeKind, launchIdentity: { ...recoveryPlan.launch, authorityParent: parent, spawner: parent },
      authorityDigest: hash(authority), localStoreBindingDigest: recoveryPlan.localStoreBindingDigest, localStoreIdentityDigest: recoveryPlan.localStoreIdentityDigest,
    };
    saveHostRow(root, { intentId, intentRevision: 1, recoveryRevision: 1, target: child, phase: "incomplete", descriptor, descriptorDigest: hash(descriptor), authority,
      localProof: null, startedAt: null, executionIdentityDigest: null, reasonCode: null, tokenDigest: target.tokenHash, sentinelDigest: rawDigest(material.sentinelCreds).slice("sha256:".length) });
    return { v: 1, kind: "manager-delegated-user-intent-execution", operation: "launch", space, instanceId: remote.instanceId,
      managerLifecycleUid: remote.lifecycleUid, requestId: "fixture-launch", serveEpoch: epoch, intentId, material, recoveryIntentRevision: 1 };
  };
  remote.delegatedRecovery = { assignmentRevision: 1, registrationProof, call: async (input) => {
    const request = parseRemoteDelegatedRecoveryRequest(input);
    assert.equal(request.space, space);
    assert.equal(request.accountPublicKey, accountPublicKey);
    assert.equal(request.instanceId, remote.instanceId);
    assert.equal(request.managerLifecycleUid, remote.lifecycleUid);
    assert.equal(request.serveEpoch, epoch);
    assert.equal(request.currentRegistrationRevision, revision);
    assert.equal(request.registrationProof, registrationProof);
    assert.equal(request.assignmentRevision, 1);
    if (request.operation === "scan" && slowScan) {
      slowScan = false;
      const result = act(request);
      await delay(12_000);
      return reply(request, result);
    }
    if (request.operation === "confirm" && request.body.target.actor === "restart_prepared") {
      act(request);
      throw new Error("fixture loses the reply after durable confirmation");
    }
    if (request.operation === "claim" && request.body.target.actor === badClaim && !existsSync(join(root, "permit-claim"))) {
      return { ...reply(request, act(request)), serveEpoch: epoch + 1 };
    }
    return reply(request, act(request));
  } };

  function act(request: RemoteDelegatedRecoveryRequest): unknown {
    switch (request.operation) {
      case "scan": {
        const { cursor, scanBinding } = request.body;
        if (!cursor) {
          open = false;
          const records = Object.keys(intents).filter(name => existsSync(path(root, name))).map(name => wireRow(hostRow(root, name)));
          scan = { records, binding: { scanId: mintLifecycleUid(), accountPublicKey, managerInstanceId: remote.instanceId, managerLifecycleUid: remote.lifecycleUid,
            assignmentRevision: 1, currentRegistrationRevision: revision, currentServeEpoch: epoch, sourceRevision: 1,
            memberCount: records.length, membersDigest: hash(records.map(row => [row.intentId, row.recoveryRevision, row.descriptorDigest])) } };
        } else assert.deepEqual(scanBinding, scan?.binding);
        const { binding, records } = scan!;
        const index = cursor ? Number(cursor) : 0;
        return { scanBinding: binding, records: records.slice(index, index + 1), nextCursor: index + 1 < records.length ? String(index + 1) : null, complete: index + 1 >= records.length };
      }
      case "confirm": {
        const { target, localProof, intentId, expectedIntentRevision } = request.body;
        const row = hostRow(root, target.actor);
        assert.deepEqual(row.target, target);
        assert.equal(row.intentId, intentId);
        assert.equal(row.intentRevision, expectedIntentRevision);
        assert.equal(localProof.actorTokenDigest, row.tokenDigest);
        assert.equal(localProof.sentinelDigest, row.sentinelDigest);
        assert.equal(localProof.storeBindingDigest, row.descriptor?.localStoreBindingDigest);
        assert.equal(localProof.storeIdentityDigest, row.descriptor?.localStoreIdentityDigest);
        saveHostRow(root, { ...row, localProof, phase: "prepared", intentRevision: 2, recoveryRevision: 2 });
        return { intentId, target, intentRevision: 2, recoveryRevision: 2, prepared: true };
      }
      case "claim": {
        const { intentId, target, expectedOrigin, expectedRecoveryRevision, attemptId, scanBinding } = request.body;
        const row = hostRow(root, target.actor);
        assert.deepEqual(scanBinding, scan?.binding);
        assert.deepEqual(row.target, target);
        assert.deepEqual(row.descriptor?.origin, expectedOrigin);
        assert.equal(row.intentId, intentId);
        assert.equal(row.recoveryRevision, expectedRecoveryRevision);
        const claim = { id: mintLifecycleUid(), epoch };
        saveHostRow(root, { ...row, claim, recoveryRevision: row.recoveryRevision + 1 });
        return { claimId: claim.id, attemptId, record: wireRow(hostRow(root, target.actor)), claimEpoch: epoch };
      }
      case "settle": {
        const { claimId, settleId, expectedRecoveryRevision, observation } = request.body;
        const row = scan!.records.map(({ target }) => hostRow(root, target.actor)).find(row => row.claim?.id === claimId)!;
        assert.equal(row.claim?.epoch, epoch);
        assert.equal(row.recoveryRevision, expectedRecoveryRevision);
        if (request.body.observation === "bound") assert.equal(request.body.executionIdentityDigest, row.executionIdentityDigest);
        const recoveryRevision = row.recoveryRevision + 1;
        saveHostRow(root, { ...row, phase: observation === "bound" ? "bound" : row.phase, recoveryRevision,
          ...(request.body.observation === "bound" ? { settledEpoch: epoch } : { lastHeld: request.body.reasonCode }) });
        return { claimId, settleId, recoveryRevision, observation };
      }
      case "finish": {
        const { scanBinding, finishId, expectedScopeRevision } = request.body;
        assert.deepEqual(scanBinding, scan?.binding);
        assert.equal(expectedScopeRevision, scanBinding.sourceRevision);
        assert(scan!.records.every(row => hostRow(root, row.target.actor).settledEpoch === epoch));
        open = true;
        return { scanId: scanBinding.scanId, finishId, scopeRevision: expectedScopeRevision, admission: "open" };
      }
      case "watch": return { revision: 1, scanInvalidated: false };
    }
  }
}

function reply(request: RemoteDelegatedRecoveryRequest, result: unknown) {
  const { v, kind, space, accountPublicKey, assignmentRevision, instanceId, managerLifecycleUid, currentRegistrationRevision, serveEpoch, requestId, operation } = request;
  return { v, kind, space, accountPublicKey, assignmentRevision, instanceId, managerLifecycleUid, currentRegistrationRevision, serveEpoch, requestId, operation, ok: true, result };
}
