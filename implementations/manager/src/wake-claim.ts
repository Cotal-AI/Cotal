import { closeSync, constants, fsyncSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { acquireLock, assertLifecycleToken, ensureDirNoSymlink, writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { flushEndingDirectory, updateRunEnding } from "@cotal-ai/seat";
import { bootIdentity, isBootIdentity, spaceSegment } from "@cotal-ai/workspace";
import { z } from "zod";
import { readOwnedPrivateFile } from "./owned-private-file.js";
import { readPrivateSeatRecord, sameSeatIdentity, type AsleepSeatRecord, type SeatRecord } from "./resume.js";
import { matchingSeatEnding } from "./seat-ending.js";
import { restartEnding, type ShutdownEvidence } from "./restart-ending.js";
import { processHost } from "./runtime/stopped-processes.js";

const bootId = z.string().refine(isBootIdentity);
const receipt = z.strictObject({
  version: z.literal(1), instanceId: z.string(), lifecycleUid: z.string(), host: z.string(), boot: bootId,
  state: z.enum(["pending", "started", "failed"]),
  automaticBoot: bootId.optional(),
  automaticRun: z.string().min(1).optional(),
  // Retain this across failed explicit wakes. Only a successful explicit start clears it.
  recoveredAt: z.number().int().positive().optional(),
});
type Receipt = z.infer<typeof receipt>;

function previousClaim(path: string): Receipt | "damaged" | undefined {
  let text;
  try { text = readOwnedPrivateFile(path, true); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (text === undefined) throw new Error("the prior wake claim is unreadable");
  try { return receipt.parse(JSON.parse(text)); }
  catch { return "damaged"; }
}

function persist(path: string, value: Receipt, create: boolean, depth: number): void {
  const text = `${JSON.stringify(receipt.parse(value))}\n`;
  if (create) writeSecretFileCreateOnly(path, text);
  else writeSecretFileAtomic(path, text);
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  let dir = dirname(path);
  for (let i = 0; i <= depth; i++, dir = dirname(dir)) flushEndingDirectory(dir);
  if (readOwnedPrivateFile(path) !== text) throw new Error("the wake claim changed before readback");
}

export type PlacementRefusal = "no-room" | "former-run-not-proved-ended" | "restarted-again" | "conversation-not-reopenable";
export type AutomaticWake = {
  runId: string;
  refused(reason: PlacementRefusal): void;
  confirmAuthority(record: AsleepSeatRecord): Promise<void>;
  evidence?: ShutdownEvidence;
  /** Recheck the host setting, other Managers, permission holds and delivery handoff at placement. */
  checkPlacement(record: AsleepSeatRecord): true;
};
export type WakeClaim = ReturnType<typeof lockWake>;

/** Serialize all writers for this lifecycle, independent of which Manager currently owns it.
 * The lock can be reclaimed after a crash. That alone never clears the durable pending start. */
export function lockWake(root: string, record: AsleepSeatRecord, automatic?: AutomaticWake) {
  const { instanceId, agent: { identity: { lifecycleUid }, name, space } } = record;
  const boot = bootIdentity(), host = processHost();
  if (!boot || !host || process.platform === "win32") throw new Error("durable wake claims are unavailable on this host");
  const parts = [".cotal", "wake-claims", spaceSegment(space)];
  const dir = ensureDirNoSymlink(root, ...parts);
  const path = join(dir, `${assertLifecycleToken(lifecycleUid)}.json`);
  const lock = acquireLock(`${path}.lock`, { waitMs: 0, onTimeout: () => new Error("another wake owns this lifecycle") });
  let closed = false, used = false, pending: Receipt | undefined;
  const sameSeat = (current: SeatRecord) => current.instanceId === instanceId && current.agentUid === record.agentUid &&
    sameSeatIdentity(current.agent.identity, record.agent.identity);
  const checkSeat = (expected: AsleepSeatRecord) => {
    const current = readPrivateSeatRecord(root, space, name);
    if (!current || !sameSeat(current) || !isDeepStrictEqual(current, JSON.parse(JSON.stringify(expected))))
      throw new Error("the retained seat changed before wake");
  };
  try { checkSeat(record); } catch (error) { lock.release(); throw error; }
  return {
    get pending() { return pending !== undefined; },
    get automatic() { return automatic; },
    /** Every spawn journals its placement first. An explicit wake can take over only after
     * the Manager proved all those executions ended while holding this lock. */
    start(expected: AsleepSeatRecord) {
      if (closed || used || expected.state !== "asleep") throw new Error("wake claim is not available");
      used = true;
      checkSeat(expected);
      const stored = previousClaim(path);
      const prior = stored === "damaged" || stored?.host !== host ? undefined : stored;
      if (prior && (prior.instanceId !== instanceId || prior.lifecycleUid !== lifecycleUid))
        throw new Error("the prior wake claim belongs to another seat");
      const uncertain = stored !== undefined && (!prior || prior.state === "pending");
      const match = expected.stopped?.reason === "host-restarted" ? matchingSeatEnding(root, space, name, instanceId, lifecycleUid) : undefined;
      if (automatic) {
        if (uncertain) throw new Error("the prior wake has no confirmed outcome");
        if (prior?.automaticRun === automatic.runId || prior?.automaticBoot?.toLowerCase() === boot.toLowerCase())
          throw new Error("automatic wake already attempted for this run or boot");
        const ending = match?.row;
        if (ending?.recovery?.state !== "waiting" || ending.recovery.boot !== boot || ending.runId !== automatic.runId ||
            expected.sleep.sessionId !== record.sleep.sessionId || expected.agent.launch.sessionId !== expected.sleep.sessionId ||
            restartEnding(ending, expected.priorProcesses, automatic.evidence) !== "shutdown")
          throw new Error("the earlier shutdown could not be verified");
        if (automatic.checkPlacement(expected) !== true) throw new Error("restart placement was not confirmed");
        if (prior?.recoveredAt !== undefined && (!Number.isSafeInteger(ending.at) || ending.at - prior.recoveredAt < 600_000)) {
          automatic.refused("restarted-again");
          throw new Error("the computer restarted again too soon");
        }
      }
      // Invalidate a retry before either form of wake can create a child. A crash between
      // these writes leaves a claimed ending, never a resumable wait.
      if (match?.row.recovery?.state === "waiting") {
        let claimed = false;
        updateRunEnding(match.target, row => {
          if ((automatic && row.state === "requested") || !isDeepStrictEqual(row, match.row)) return row;
          claimed = true;
          return { ...row, recovery: { state: "claimed", boot } };
        });
        if (!claimed) throw new Error("the recovery decision changed before wake");
      }
      const next: Receipt = { version: 1, instanceId, lifecycleUid, host, boot, state: "pending",
        automaticBoot: automatic || uncertain ? boot : prior?.automaticBoot,
        automaticRun: automatic?.runId ?? prior?.automaticRun, recoveredAt: prior?.recoveredAt };
      persist(path, next, stored === undefined, parts.length);
      pending = next;
    },
    /** Leave the claim pending when the process or its recorded outcome is uncertain. */
    finish(started: boolean) {
      if (closed || !pending) throw new Error("no pending wake claim");
      const current = readPrivateSeatRecord(root, space, name);
      if (!current || !sameSeat(current) || current.state !== (started ? "live" : "asleep") ||
          (automatic && current.agent.launch.sessionId !== record.sleep.sessionId)) throw new Error("wake outcome not recorded");
      if (!isDeepStrictEqual(previousClaim(path), JSON.parse(JSON.stringify(pending))))
        throw new Error("the pending wake claim changed");
      persist(path, { ...pending, state: started ? "started" : "failed",
        recoveredAt: started ? (automatic ? Date.now() : undefined) : pending.recoveredAt }, false, parts.length);
      pending = undefined;
    },
    release() { closed = true; lock.release(); },
  };
}
