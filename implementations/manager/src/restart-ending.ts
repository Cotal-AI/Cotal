import { isDeepStrictEqual } from "node:util";
import { retireRunEnding, updateRunEnding, type RunEnding, type RunEndingTarget } from "@cotal-ai/seat";
import { bootIdentity } from "@cotal-ai/workspace";
import { stoppedOnEarlierBoot } from "./runtime/stopped-processes.js";

/** A host observation, never supplied by a wake caller. A timestamp alone cannot establish boot order. */
export type ShutdownEvidence = Pick<RunEnding, "host" | "boot" | "instanceId" | "lifecycleUid" | "runId"> & {
  nextBoot: string;
  shutdownBeganAt: number;
  sessionEndedFirst: boolean;
};

// Only observations of an exit can be corroborated after the fact. An idle Manager,
// a lost service or lease, and a failed replacement are not observations of shutdown.
const observedExits = new Set([
  "custodian-observed-exit", "manager-observed-exit", "manager-signal", "service-observed-manager-exit",
  "windows-manager-root-exit", "windows-seat-root-exit",
]);

type Decision = NonNullable<RunEnding["recovery"]>;
export type RecoveryReason = Extract<Decision, { state: "not-started" }>["reason"];

/** Keep a decision with the run that was considered, never with a name a later run can reuse. */
export function saveRecoveryDecision(target: RunEndingTarget, decision: Exclude<Decision, { state: "claimed" }>): boolean {
  try {
    const saved = updateRunEnding(target, row => {
      if (row.state === "requested" || (row.recovery && row.recovery.state !== "waiting")) return row;
      if (decision.state === "waiting" && row.recovery?.boot === decision.boot) return row;
      return { ...row, recovery: decision };
    });
    return saved.state !== "requested" && isDeepStrictEqual(saved.recovery, decision);
  } catch {
    // An unconfirmed refusal must not leave the old shutdown as permission for another boot.
    try { retireRunEnding(target); } catch { return false; }
    return decision.state === "not-started";
  }
}

/** Classify a digest-matched ending only. Even a shutdown still needs the ordinary wake checks. */
export function restartEnding(
  row: RunEnding | undefined, previous: { boot?: string; host?: string } | undefined, evidence?: ShutdownEvidence,
): "shutdown" | RecoveryReason {
  if (!row?.recordDigest || !previous || !stoppedOnEarlierBoot(previous) || row.host !== previous.host ||
      row.boot.toLowerCase() !== previous.boot?.toLowerCase()) return "record-missing";
  if (row.state === "requested") return "stop-requested";
  if (row.recovery?.state === "not-started") return row.recovery.reason;
  if (row.recovery?.state === "claimed") return "failed";
  if (row.once) return "one-task";
  if (row.state === "running" || !row.cause || !observedExits.has(row.cause)) return "end-not-explained";
  if (evidence && (evidence.host !== row.host || evidence.boot !== row.boot || evidence.nextBoot !== bootIdentity() ||
      evidence.instanceId !== row.instanceId || evidence.lifecycleUid !== row.lifecycleUid || evidence.runId !== row.runId ||
      evidence.sessionEndedFirst !== false)) return "end-not-explained";
  if (row.state === "shutdown") return "shutdown";
  if (row.state === "unexplained" && evidence && Number.isSafeInteger(evidence.shutdownBeganAt) &&
      evidence.shutdownBeganAt > 0 && evidence.shutdownBeganAt < row.at) return "shutdown";
  return "end-not-explained";
}
