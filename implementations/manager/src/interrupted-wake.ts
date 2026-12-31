import { hostname } from "node:os";
import { bootIdentity, isBootIdentity } from "@cotal-ai/workspace";
import type { AsleepSeatRecord, StoppedExecution } from "./resume.js";
import { processHost, recordedProcessExited, stoppedOnEarlierBoot, stoppedProcessRefusal } from "./runtime/stopped-processes.js";

export function interruptedExecution(record: AsleepSeatRecord, confirmedExit = false): StoppedExecution {
  const { wakeProcess, wakeBoot, wakeHost } = record;
  return {
    boot: wakeProcess?.boot ?? wakeBoot, host: wakeProcess?.host ?? wakeHost,
    group: wakeProcess?.group, workReference: wakeProcess?.workReference,
    process: wakeProcess?.pid !== undefined && wakeProcess.start !== undefined ? { pid: wakeProcess.pid, start: wakeProcess.start } : undefined,
    unconfirmed: !confirmedExit && interruptedWakeState(record) !== "ended" ? true : undefined,
  };
}

/** What is proved about the run of an interrupted wake. In a work container, the recorded process can be
 *  the one that only started the agent, so its end does not prove the end of the run. */
export function interruptedWakeState(record: AsleepSeatRecord): "ended" | "starter-ended" | "running" | "unknown" {
  const { wakeProcess: identity, wakeBoot, wakeHost } = record;
  const host = identity?.host ?? wakeHost;
  if (stoppedOnEarlierBoot({ boot: identity?.boot ?? wakeBoot, host })) return "ended";
  // As in recoverStoppedLaunch: a process number of an unnamed computer proves nothing.
  if (host === undefined || host !== processHost()) return "unknown";
  if (identity?.boot?.toLowerCase() !== bootIdentity()?.toLowerCase() || !identity?.boot || identity.pid === undefined || identity.start === undefined) return "unknown";
  if (record.stopped && stoppedProcessRefusal(identity)) return "unknown";
  if (!recordedProcessExited({ pid: identity.pid, start: identity.start })) return "running";
  return identity.workReference ? "starter-ended" : "ended";
}

/** Why a seat is neither woken nor removed while its process may still run, and what a person can do about it. */
export function heldProcessText(record: AsleepSeatRecord): string {
  const { wakeProcess, wakeBoot, wakeHost } = record;
  const held = `${record.agent.name}'s process has not confirmed exit; custody was kept`;
  if (interruptedWakeState(record) === "running")
    return `${held}. Process ${wakeProcess!.pid} still runs on ${hostname()}: end it there, then try again`;
  // A later boot of the same computer proves the exit where nothing else does.
  const host = wakeProcess?.host ?? wakeHost;
  return host !== undefined && host === processHost() && isBootIdentity(wakeProcess?.boot ?? wakeBoot)
    ? `${held}. It can be woken or stopped once ${hostname()} has been restarted` : held;
}
