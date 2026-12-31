import { contractDigest, rejectionText, type AgentHandle, type GoalResultFact } from "@cotal-ai/core";
import { EndingNote } from "@cotal-ai/seat";
import { withTimeout } from "./manager-timeout.js";
import { seatEndingOf, stopSeatRun } from "./seat-ending.js";

/** Why an accepted agent start ended `failed`, as far as the Manager saw it. */
export type StartFailureCause =
  /** An error ended the start, such as a program that isn't installed. */
  | "launch-error"
  /** The program ended, or never ran, before the Manager saw the agent join. */
  | "ended-in-start"
  /** No confirmed startup by the time the Manager stopped waiting. */
  | "startup-not-confirmed"
  /** Nothing proved that the agent is woken while it is idle. */
  | "wake-not-proven"
  /** The agent's session, or the record a Manager restart needs, could not be proved or written. */
  | "session-not-proven";

const START_FAILED_KIND = "ai.cotal.manager.start-failed";
/** The most bytes a failed result may take with its cause. SPEC 13.12 has every broker carry four times as much. */
const RESULT_WITH_CAUSE_MAX_BYTES = 64 * 1024;

/** The data of a failed start's result `fact`: its sentence, `details` that came with the error, and one entry with the
 *  Manager's cause. A result that would be too large with its cause goes without it. Data that comes without a cause stays as it is. */
export function failedStartData(fact: Omit<GoalResultFact, "outcomeDigest" | "data">, data: { error: string; details?: unknown }, cause: StartFailureCause | undefined): { error: string; details?: unknown } {
  if (cause === undefined) return data;
  const others = (Array.isArray(data.details) ? data.details : []).filter((entry) => typeof entry?.kind === "string" && entry.kind !== START_FAILED_KIND);
  const named = { error: data.error, details: [...others, { kind: START_FAILED_KIND, cause }] };
  if (Buffer.byteLength(JSON.stringify({ ...fact, outcomeDigest: contractDigest(named), data: named })) <= RESULT_WITH_CAUSE_MAX_BYTES) return named;
  return { error: data.error, ...(others.length ? { details: others } : {}) };
}

/** End the process of a start that failed before an agent took it, and wait for its end. Its credentials go next, and
 *  the name with them. A process that is not proved to have ended is named in the log. */
export async function endFailedStart(name: string, { handle, lifecycleUid }: { handle: AgentHandle; lifecycleUid: string }, ended: (handle: AgentHandle) => Promise<void>): Promise<void> {
  try {
    stopSeatRun(handle, EndingNote.requested(seatEndingOf(handle), "failed-start"), false);
    await ended(handle);
  } catch (e) {
    console.error(`! ${name}: the process of the failed start is not proved to have ended (lifecycle ${lifecycleUid}): ${rejectionText(e)}`);
  }
}

/** What a started agent's program said last, for a start that its startup watch or its own end refused. */
export async function startupFailureDetail(a: { name: string; handle: AgentHandle }, outcome: "failed" | "exited"): Promise<string> {
  const failure = outcome === "failed" ? "startup confirmation failed" : "the seat exited before startup confirmation completed";
  try {
    // The startup watch can report failure before the runtime records the diagnostic on exit.
    if (a.handle.waitForExit)
      await withTimeout(a.handle.waitForExit(), 10_000, "seat exit was not confirmed within 10000ms");
    const diagnostic = a.handle.exitInfo?.()?.diagnostic?.replace(/\p{Cs}/gu, "\uFFFD");
    if (diagnostic) return outcome === "failed" ? `${a.name}: ${diagnostic}` : `${a.name}: ${failure}. Its last output: ${diagnostic}`;
  } catch (error) {
    return `${a.name}: ${failure}; ${rejectionText(error).replace(/\p{Cs}/gu, "\uFFFD")}. See the manager log.`;
  }
  return `${a.name}: ${failure}. See the manager log.`;
}
