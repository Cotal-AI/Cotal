import { LOCAL_ONLY_SENTENCE } from "./manager-adoption.js";
import type { DaemonStatus } from "./protocol.js";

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
export type RetainedCut = RetainedExpectation & { cutAt: number };

/** The service occurrence a status reply came from: the authenticated lock holder, and on Linux owner/worker the
 *  owner's id of the worker that produced it (`worker` undefined when the reply carried none). */
export type ServiceOccurrence = { owner: { pid: number; birth: string }; worker?: string };

/** The occurrence fence for the retain step. Not defined yet: it admits nothing. */
export function retainedOccurrence(_cut: ServiceOccurrence, _first: ServiceOccurrence | undefined, _now: ServiceOccurrence, _workerMode: boolean):
  { state: "pinned"; pin: ServiceOccurrence } | { state: "unknown" | "changed"; reason: string } {
  return { state: "unknown", reason: "the service occurrence fence is not built" };
}

/** The rows a status read gives for the retain step. Only a worker started after the cut attests for its
 *  attempt; a row without the service's own local proof is unproven. */
export function retainedObservations(status: DaemonStatus, cut: RetainedCut): RetainedObservation[] {
  const started = Date.parse(status.startedAt);
  const attempt = Number.isFinite(started) && started > cut.cutAt ? cut.attempt : "before the cut";
  return (status.managers ?? []).flatMap(row => row.pid === undefined || !row.instanceId ? [] : [{
    space: row.space, instanceId: row.instanceId, pid: row.pid, birth: row.unitBirth ?? "", workerVersion: status.version, attempt,
    local: row.localProof === true && row.unitBirth ? "proven" as const : "unproven" as const,
    mesh: row.probeClass ?? "unclassified",
  }]);
}
