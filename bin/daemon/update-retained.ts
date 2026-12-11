/** Whether the installed worker still supervises every exact Manager an update set out to retain.
 *  Each Manager is matched by space, instance, pid and boot-scoped birth, by the worker's version and by
 *  the update attempt, with local proof; the mesh answer only decides how the result is worded. */
export type RetainedExpectation = { version: string; attempt: string; managers: readonly { space: string; instanceId: string; pid: number; birth: string }[] };
export type RetainedObservation = {
  space: string; instanceId: string; pid: number; birth: string; workerVersion: string; attempt: string;
  local: "proven" | "unproven"; mesh: "answering" | "unavailable" | "denied" | "mismatch" | "unclassified";
};
export type RetainedContinuity = { state: "settled" } | { state: "settled-local"; line: string } | { state: "refused"; reason: string };

export function retainedContinuity(_expect: RetainedExpectation, _observed: readonly RetainedObservation[]): RetainedContinuity {
  return { state: "refused", reason: "retained continuity is not evaluated yet" };
}
