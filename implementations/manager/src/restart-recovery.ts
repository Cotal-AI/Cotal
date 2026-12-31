import { setTimeout as pause } from "node:timers/promises";
import { EndingNote, type RunEnding } from "@cotal-ai/seat";
import { bootIdentity } from "@cotal-ai/workspace";
import type { ControlReply } from "@cotal-ai/core";
import { matchingSeatEnding } from "./seat-ending.js";
import { restartEnding, saveRecoveryDecision, type RecoveryReason as Reason, type ShutdownEvidence } from "./restart-ending.js";
import type { AsleepSeatRecord } from "./resume.js";
import type { AutomaticWake } from "./wake-claim.js";
import { withTimeout } from "./manager-timeout.js";

// Only the boot owner can supply these observations. No setting, evidence or wake mode comes from a control request.
export interface RecoveryHost {
  shutdownEvidence(row: RunEnding): Promise<ShutdownEvidence | undefined>;
  setting(): "on" | "off" | "setting-unreadable";
  soleManager(instanceId: string): boolean;
  permissionClear(record: AsleepSeatRecord): boolean;
  /** A permanent connector capability. Temporary loss of the stream is authority-unreadable. */
  supportsRecoveryDelivery(record: AsleepSeatRecord): boolean;
  /** Prove no intervening Stop, hold, revocation or switch-off since this run entered its wait. */
  waitUninterrupted(row: RunEnding): boolean;
  authorityStatus(record: AsleepSeatRecord): Promise<"available" | "authority-ended" | "authority-unreadable">;
}

export type RecoveryResult = { state: "started" | "unknown" } | { state: "not-started"; reason: Reason };
const refusal = (reason: Reason): RecoveryResult => ({ state: "not-started", reason });

/** Called under seat serialization, including before the first recovery round starts. */
export function stopWaitingRecovery(root: string, record: AsleepSeatRecord, verifiesStops: boolean): boolean {
  if (record.stopped?.reason !== "host-restarted") return true;
  const { space, name, identity } = record.agent;
  const match = matchingSeatEnding(root, space, name, record.instanceId, identity.lifecycleUid);
  // Before the scan there is no in-memory result, even if an earlier Manager saved a wait.
  if (!match) return !verifiesStops;
  if (!verifiesStops && match.row.recovery?.state !== "waiting") return true;
  return EndingNote.requested(match.target, "sleep").confirmed;
}

function hostRefusal(host: RecoveryHost, record: AsleepSeatRecord): Reason | undefined {
  const setting = host.setting();
  if (setting !== "on") return setting === "off" ? "off" : "setting-unreadable";
  if (host.soleManager(record.instanceId) !== true) return "other-manager";
  if (host.permissionClear(record) !== true) return "permission-hold";
  if (host.supportsRecoveryDelivery(record) !== true) return "failed";
}

/** Give every seat a turn before backing off. Waiting for the network never occupies a launch slot. */
export async function recoverSeats(
  seats: { steps: AsyncGenerator<void, RecoveryResult>; finish(result: RecoveryResult): void }[],
  signal: AbortSignal, until: number,
): Promise<void> {
  let delay = 1_000;
  while (seats.length) {
    const retry: typeof seats = [];
    let next = 0;
    const worker = async () => {
      while (next < seats.length) {
        const seat = seats[next++]!;
        try {
          const step = await seat.steps.next();
          if (step.done) seat.finish(step.value);
          else retry.push(seat);
        } catch { seat.finish({ state: "unknown" }); }
      }
    };
    await Promise.all([worker(), worker()]);
    seats = retry;
    if (seats.length && !signal.aborted && performance.now() < until) {
      await pause(Math.min(delay, Math.max(0, until - performance.now())), undefined, { signal, ref: false })
        .catch(error => { if (!signal.aborted) throw error; });
      delay = Math.min(delay * 2, 60_000);
    }
  }
}

/** A retry always targets the original entry and run. It never follows a name to its replacement. */
export async function* recoverAfterRestart(
  root: string, initial: AsleepSeatRecord, host: RecoveryHost, signal: AbortSignal,
  current: () => AsleepSeatRecord | undefined, wake: (attempt: AutomaticWake) => Promise<ControlReply>, until: number,
): AsyncGenerator<void, RecoveryResult> {
  if (signal.aborted || performance.now() >= until) return refusal("failed");
  const { instanceId, agent: { name, space, identity } } = initial;
  const boot = bootIdentity();
  if (!boot || initial.state !== "asleep" || initial.stopped?.reason !== "host-restarted" || identity.mode === "open")
    return refusal("record-missing");
  const ending = () => matchingSeatEnding(root, space, name, instanceId, identity.lifecycleUid);
  const match = ending();
  if (!match) return refusal("record-missing");
  const { row: first, target } = match;
  const finish = (reason: Reason): RecoveryResult => {
    // A Stop can arrive while a host read is pending. Its receipt is already terminal.
    const row = ending()?.row;
    if (row?.runId === first.runId && row.state === "requested") return refusal("stop-requested");
    if (!saveRecoveryDecision(target, { boot, state: "not-started", reason })) return { state: "unknown" };
    return refusal(reason);
  };
  if (first.state === "requested") return refusal("stop-requested");
  if (first.recovery?.state === "not-started") return refusal(first.recovery.reason);
  if (first.recovery?.state === "claimed") return { state: "unknown" };
  if (first.recovery?.state === "waiting" && first.recovery.boot !== boot && host.waitUninterrupted(first) !== true)
    return finish("failed");
  if (!saveRecoveryDecision(target, { boot, state: "waiting", claimed: false, childStarted: false })) return { state: "unknown" };
  if (first.once || first.state === "running") {
    const reason = restartEnding(first, initial.priorProcesses);
    return finish(reason === "shutdown" ? "failed" : reason);
  }
  const timeout = () => Math.min(8_000, Math.max(0, until - performance.now()));
  let evidence: ShutdownEvidence | undefined;
  if (first.state === "unexplained") {
    try { evidence = await withTimeout(host.shutdownEvidence(first), timeout(), "shutdown evidence unavailable"); }
    catch { /* Without positive evidence this exit stays unexplained. */ }
  }
  const authority = async (record: AsleepSeatRecord) => {
    try { return await withTimeout(host.authorityStatus(record), timeout(), "authority unavailable"); }
    catch { return "authority-unreadable" as const; }
  };
  let last: Reason = "failed";
  const check = (record: AsleepSeatRecord): Reason | undefined => {
    if (signal.aborted || bootIdentity() !== boot || current() !== record || record.state !== "asleep" ||
        record.stopped?.reason !== "host-restarted" || record.instanceId !== instanceId ||
        record.agent.identity.lifecycleUid !== identity.lifecycleUid || record.sleep.sessionId !== initial.sleep.sessionId)
      return "record-missing";
    if (record.sleep.wakeBy !== undefined && Date.now() >= record.sleep.wakeBy) return "deadline-passed";
    const row = ending()?.row;
    if (!row || row.runId !== first.runId) return "record-missing";
    const verdict = restartEnding(row, record.priorProcesses, evidence);
    if (verdict !== "shutdown") return verdict;
    if (row.recovery?.state !== "waiting" || row.recovery.boot !== boot) return "failed";
    return hostRefusal(host, record) ?? (host.waitUninterrupted(first) === true ? undefined : "failed");
  };
  while (!signal.aborted && performance.now() < until) {
    const record = current();
    if (!record) return refusal("record-missing");
    const reason = check(record);
    const status = reason ?? await authority(record);
    if (status !== "available") last = status;
    else {
      if (signal.aborted || performance.now() >= until) break;
      let denied: Reason | undefined;
      const reply = await wake({
        runId: first.runId, evidence,
        refused(reason) { denied = reason; },
        async confirmAuthority(retained) {
          const status = await authority(retained);
          if (status === "available") return;
          denied = status;
          throw new Error("restart authority could not be confirmed");
        },
        checkPlacement(retained) {
          denied = check(retained);
          if (denied || performance.now() >= until) throw new Error("restart recovery is no longer permitted");
          return true;
        },
      });
      if (reply.ok) return { state: "started" };
      if (reply.outcome !== "not-executed") return { state: "unknown" };
      last = denied ?? (reply.code === "PERMISSION_DENIED" ? "authority-ended" : "failed");
    }
    if (last !== "setting-unreadable" && last !== "no-room" && last !== "authority-unreadable") break;
    yield;
  }
  return signal.aborted ? { state: "unknown" } : finish(last);
}
