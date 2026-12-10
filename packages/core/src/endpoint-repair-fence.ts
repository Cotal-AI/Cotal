/**
 * The decision an attributed daemon-endpoint repair makes about its frozen op, and the fences that
 * make it final (SPEC 13.1). Every write the op could still land is revision-pinned, so the repair
 * moves each pin the op could match with a write that names the repair's freeze
 * (`Cotal-Repair-Fence: <opId>:<freezeToken>`) and cannot be read as the op's commit:
 *  - the spec: the same value, pinned to the revision read, or a delete marker pinned the same way
 *    when the spec is absent (revision 0) or deregistered;
 *  - the governance head: this instance's provisional slot at the gate's generation is released,
 *    otherwise the same value is re-put pinned to its revision (or `{ commands: {} }` created when
 *    the head is absent).
 * A lost pin means something the op had in flight landed: the repair stops with `pin-lost` and the
 * next attempt starts from a fresh read.
 */
import type { KV } from "@nats-io/kv";
import { EpEnvelopeError } from "./endpoint-envelope.js";
import { GOVERN_HEAD, RECORD_KINDS, recordAtomicKey, recordSpecKey } from "./endpoint-records.js";
import { GateReconcileRefused } from "./endpoint-reconcile-refused.js";
import { completeFrozenRegistrationFromSpec, type EpIssuanceBarrier } from "./endpoint-service.js";
import type { EndpointGateRow } from "./lifecycle-state.js";
import { opMark, publishAttributed, readFrozenSpecEntry, readFrozenSpecOutcome, REPAIR_FENCE_HEADER, type SpecStream } from "./frozen-spec-outcome.js";

/** The frozen op as the repair identifies it: its id, the freeze's own revision and its intent. */
export interface FrozenOpRef {
  opId: string;
  opToken: number;
  specDigest: string;
}

/** What the repair decided: complete the committed op, or abort-reopen at the fenced spec revision. */
export type RepairDecision = { kind: "commit" } | { kind: "abort"; registrationRevision: number };

const pinLost = (what: string, e: unknown) =>
  new GateReconcileRefused("pin-lost", `the repair's ${what} lost its pin, so a write of the frozen op landed; nothing more was written and the next attempt starts from a fresh read (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);

async function pinned<T>(what: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (e) {
    if (e instanceof EpEnvelopeError && e.code === "conflict") throw pinLost(what, e);
    throw e;
  }
}

/** Read the spec once and decide (SPEC 13.1). Committed by this op: `commit`. Fenced by an earlier
 *  repair of this freeze: `abort` at that revision. Not committed: fence it now, then `abort` at the
 *  fence's revision. Advanced by anyone else: refuse, the gate stays frozen. */
export async function decideAndFenceSpec(
  recordsKv: KV, stream: SpecStream, endpoint: string, instanceId: string, op: FrozenOpRef, gateRegistrationRevision: number,
): Promise<RepairDecision> {
  const key = recordSpecKey(RECORD_KINDS.svc, [endpoint, instanceId]);
  const outcome = await readFrozenSpecOutcome(recordsKv, key, { registrationRevision: gateRegistrationRevision, ...op, stream });
  if (outcome.outcome === "committed") return { kind: "commit" };
  if (outcome.outcome === "fenced") return { kind: "abort", registrationRevision: outcome.deleted ? gateRegistrationRevision : outcome.revision };
  if (outcome.outcome === "foreign")
    throw new GateReconcileRefused("spec-advanced", `the spec advanced to revision ${outcome.revision}, and this registration did not write it (${outcome.detail}); the gate stays frozen (SPEC 13.1)`);
  const entry = outcome.entry;
  const mark = opMark(op.opId, op.opToken);
  // An absent or deregistered spec is fenced by a tagged delete marker pinned to what was read. Every
  // reader already treats it as not registered, so the abort keeps the gate's registrationRevision.
  if (entry.kind !== "put") {
    await pinned("spec fence", () => publishAttributed(stream, key, { deleteMarker: true, expectedRevision: entry.revision, header: REPAIR_FENCE_HEADER, mark }));
    return { kind: "abort", registrationRevision: gateRegistrationRevision };
  }
  const revision = await pinned("spec fence", () =>
    publishAttributed(stream, key, { bytes: entry.value!, expectedRevision: entry.revision, header: REPAIR_FENCE_HEADER, mark }));
  return { kind: "abort", registrationRevision: revision };
}

/** Fence the governance head before an abort-reopen: release this instance's provisional slot at
 *  `generation` (the binding commands kept), else re-put the head's own bytes; either way pinned to the
 *  revision read and tagged with the repair's fence. */
export async function fenceGovernance(
  recordsKv: KV, stream: SpecStream, endpoint: string, op: FrozenOpRef, generation: number, instanceId: string,
): Promise<void> {
  const key = recordAtomicKey(GOVERN_HEAD, [endpoint]);
  const entry = await readFrozenSpecEntry(recordsKv, key, stream);
  const mark = opMark(op.opId, op.opToken);
  if (entry.kind === "deleted")
    throw new GateReconcileRefused("spec-advanced", `the governance head ${key} carries a deletion marker; the gate stays frozen (SPEC 13.7)`);
  if (entry.kind === "absent") {
    await pinned("governance fence", () => publishAttributed(stream, key, { value: { commands: {} }, expectedRevision: 0, header: REPAIR_FENCE_HEADER, mark }));
    return;
  }
  const head = JSON.parse(new TextDecoder().decode(entry.value!)) as { commands?: unknown; provisional?: { instanceId?: unknown; generation?: unknown } };
  if (head.provisional?.instanceId === instanceId && head.provisional.generation === generation) {
    await pinned("governance slot release", () => publishAttributed(stream, key, { value: { commands: head.commands }, expectedRevision: entry.revision, header: REPAIR_FENCE_HEADER, mark }));
    return;
  }
  await pinned("governance fence", () => publishAttributed(stream, key, { bytes: entry.value!, expectedRevision: entry.revision, header: REPAIR_FENCE_HEADER, mark }));
}

/** Settle an attributed freeze after the repair's own revoke, broker step and keyed eviction (SPEC
 *  13.1): complete the op if it committed, else fence the spec and the governance head and abort-reopen
 *  at `generation + 1` with `processEpoch` unchanged and `registrationRevision` at the fenced revision.
 *  Both reopens are pinned to the claim's revision (`gateToken`). */
export async function settleAttributedRepair(
  recordsKv: KV,
  barrier: EpIssuanceBarrier,
  args: { endpoint: string; instanceId: string; row: EndpointGateRow; op: FrozenOpRef; gateToken: number; stream: SpecStream },
): Promise<{ completed: true; registrationRevision: number; processEpoch: number; aborted?: true }> {
  const { endpoint, instanceId, row, op, gateToken, stream } = args;
  const gate = { generation: row.generation, processEpoch: row.processEpoch, registrationRevision: row.registrationRevision, nameAuthorityRevision: row.nameAuthorityRevision };
  const decision = await decideAndFenceSpec(recordsKv, stream, endpoint, instanceId, op, row.registrationRevision);
  if (decision.kind === "commit") {
    const finished = await completeFrozenRegistrationFromSpec(recordsKv, { endpoint, instanceId, barrier, freezeToken: gateToken, gate, op, stream });
    if (finished.completed) return finished;
    if (finished.raced) throw new GateReconcileRefused("raced", `the reopen of ${endpoint}/${instanceId} lost its claim token; another repair superseded this one`);
    throw new GateReconcileRefused("pin-lost", `the spec of ${endpoint}/${instanceId} changed between the decision and the completion; the next attempt starts from a fresh read`);
  }
  await fenceGovernance(recordsKv, stream, endpoint, op, row.generation, instanceId);
  const reopened = await barrier.reopen(gateToken, { ...gate, generation: row.generation + 1, registrationRevision: decision.registrationRevision });
  if (!reopened) throw new GateReconcileRefused("raced", `the abort-reopen of ${endpoint}/${instanceId} lost its claim token; another repair superseded this one`);
  return { completed: true, registrationRevision: decision.registrationRevision, processEpoch: row.processEpoch, aborted: true };
}
