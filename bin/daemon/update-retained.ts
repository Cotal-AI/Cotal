import { LOCAL_ONLY_SENTENCE } from "./manager-adoption.js";
import type { DaemonStatus } from "./protocol.js";
import type { RetainedPending } from "@cotal-ai/workspace";

/** Whether the installed worker still supervises every exact Manager an update set out to retain.
 *  Each Manager is matched by space, instance, pid and boot-scoped birth, by the worker's version and by
 *  the update attempt, with local proof; the mesh answer only decides how the result is worded. */
export type RetainedExpectation = { version: string; attempt: string; managers: readonly { space: string; instanceId: string; pid: number; birth: string }[] };
export type RetainedObservation = {
  space: string; instanceId: string; pid: number; birth: string; workerVersion: string; attempt: string;
  local: "proven" | "unproven"; mesh: "answering" | "unavailable" | "denied" | "mismatch" | "unclassified";
};
export type RetainedContinuity = { state: "settled" } | { state: "settled-local"; line: string } | { state: "refused"; reason: string };

export function retainedContinuity(expect: RetainedExpectation, observed: readonly RetainedObservation[]): RetainedContinuity {
  if (!expect.managers.length) return { state: "refused", reason: "no retained Manager was expected" };
  const unverified: string[] = [];
  for (const manager of expect.managers) {
    const seen = observed.filter(row => row.space === manager.space);
    if (seen.length !== 1) return { state: "refused", reason: `hosted Manager ${manager.space} was not observed exactly once` };
    const row = seen[0]!;
    if (row.instanceId !== manager.instanceId || row.pid !== manager.pid || row.birth !== manager.birth)
      return { state: "refused", reason: `hosted Manager ${manager.space} is not the Manager this update retained` };
    if (row.workerVersion !== expect.version || row.attempt !== expect.attempt)
      return { state: "refused", reason: `hosted Manager ${manager.space} was not attested by Cotal ${expect.version} for this update` };
    if (row.local !== "proven") return { state: "refused", reason: `hosted Manager ${manager.space} has no local proof` };
    if (row.mesh === "unavailable") unverified.push(manager.instanceId);
    else if (row.mesh !== "answering") return { state: "refused", reason: `hosted Manager ${manager.space}: its status was ${row.mesh}` };
  }
  if (!unverified.length) return { state: "settled" };
  return { state: "settled-local", line: [`Cotal ${expect.version} is installed and its service is running.`, ...unverified.map(LOCAL_ONLY_SENTENCE)].join(" ") };
}

/** What the update knew before the cut: the attempt, the instant of the cut and each retained Manager. */
/** The service occurrence a status reply came from: the authenticated lock holder, and on Linux owner/worker the
 *  owner's id of the worker that produced it (`worker` undefined when the reply carried none). */
export type ServiceOccurrence = { owner: { pid: number; birth: string }; worker?: string };

export type RetainedCut = RetainedExpectation & { cutAt: number; occurrence: ServiceOccurrence };

const sameOwner = (a: ServiceOccurrence, b: ServiceOccurrence) => a.owner.pid === b.owner.pid && a.owner.birth === b.owner.birth;
const same = (a: ServiceOccurrence, b: ServiceOccurrence) => sameOwner(a, b) && a.worker === b.worker;

/** The occurrence fence for the retain step. The first occurrence after the cut that differs from the cut's is
 *  pinned; any later change is refused, never re-pinned. In owner/worker mode a reply without the owner's worker
 *  id is unknown, never treated as a single-process reply. It is a fence, not proof of which update restarted it. */
export function retainedOccurrence(cut: ServiceOccurrence, first: ServiceOccurrence | undefined, now: ServiceOccurrence, workerMode: boolean):
  { state: "pinned"; pin: ServiceOccurrence } | { state: "unknown" | "changed"; reason: string } {
  if (workerMode && now.worker === undefined) return { state: "unknown", reason: "the service did not identify the worker that answered" };
  if (first !== undefined) return same(first, now) ? { state: "pinned", pin: first } : { state: "changed", reason: "the background service changed again during the update" };
  if (same(cut, now)) return { state: "unknown", reason: "the background service has not yet changed to the installed version" };
  return { state: "pinned", pin: now };
}

/** The rows a status read gives for the retain step. Only a reply from the fenced occurrence counts for this
 *  attempt; a row without the service's own local proof is unproven. */
export function retainedObservations(status: DaemonStatus, cut: RetainedCut, fenced: boolean): RetainedObservation[] {
  const attempt = fenced ? cut.attempt : "outside the fenced service occurrence";
  return (status.managers ?? []).flatMap(row => row.pid === undefined || !row.instanceId ? [] : [{
    space: row.space, instanceId: row.instanceId, pid: row.pid, birth: row.unitBirth ?? "", workerVersion: status.version, attempt,
    local: row.localProof === true && row.unitBirth ? "proven" as const : "unproven" as const,
    mesh: row.probeClass ?? "unclassified",
  }]);
}

/** What the reconcile child knows when its retained Managers settle on local proof only. */
export type RetainedWriteFacts = {
  workerMode: boolean;
  cut: ServiceOccurrence;
  pin: ServiceOccurrence;
  /** The cut's lock holder now: gone, or alive with the birth read for its pid (undefined when unreadable). */
  cutHolder: { state: "dead" } | { state: "alive"; birth: string | undefined };
  /** The service lock holder now, or undefined when none could be read. */
  holder: { pid: number; birth: string } | undefined;
  workerVersion: string;
  target: string;
};

/** Whether the child may record the paused retained decision: only on a single-process service whose holder at
 *  the cut is gone (an unreadable start is not proof of that), whose holder now is the pinned occurrence, and whose
 *  Managers were attested by the target. */
export function retainedWriteDecision(facts: RetainedWriteFacts): { write: true } | { write: false; reason: string } {
  if (facts.workerMode) return { write: false, reason: "the service runs a separate worker" };
  if (sameOwner(facts.cut, facts.pin)) return { write: false, reason: "the service has not changed since the cut" };
  const gone = facts.cutHolder.state === "dead" || facts.cutHolder.birth !== undefined && facts.cutHolder.birth !== facts.cut.owner.birth;
  if (!gone) return { write: false, reason: "the service that ran before the update is not proved gone" };
  if (!facts.holder || facts.holder.pid !== facts.pin.owner.pid || facts.holder.birth !== facts.pin.owner.birth)
    return { write: false, reason: "the service now is not the one the update verified" };
  if (facts.workerVersion !== facts.target) return { write: false, reason: `the service does not run Cotal ${facts.target}` };
  return { write: true };
}

/** Whether a value read back from the journal is a complete cut. */
export function isRetainedCut(value: unknown): value is RetainedCut {
  const cut = value as RetainedCut | undefined;
  return !!cut && typeof cut.version === "string" && typeof cut.attempt === "string" && typeof cut.cutAt === "number" && Array.isArray(cut.managers)
    && cut.managers.every(m => m && typeof m.space === "string" && typeof m.instanceId === "string" && Number.isSafeInteger(m.pid) && typeof m.birth === "string")
    && !!cut.occurrence && Number.isSafeInteger(cut.occurrence.owner?.pid) && typeof cut.occurrence.owner?.birth === "string";
}

/** The reconcile child's local-only result, written durably before it exits so it is never read as success: the
 *  paused retained decision when `retainedWriteDecision` allows it; otherwise the step is refused as before. */
export function recordRetainedLocal(write: (pending: RetainedPending) => boolean, pending: RetainedPending, facts: RetainedWriteFacts): void {
  const decision = retainedWriteDecision(facts);
  if (!decision.write) throw new Error(`the retained Managers settled on local proof only, and the update cannot record that: ${decision.reason}`);
  if (!write(pending)) throw new Error("the retained Managers settled on local proof only, and the update recovery record is no longer this transaction's");
}
