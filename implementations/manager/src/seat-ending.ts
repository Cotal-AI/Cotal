import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, openSync, readdirSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertLifecycleToken, ensureDirNoSymlink, mintLifecycleUid, realDirNoSymlink, writeSecretFileCreateOnly, type AgentHandle, type LaunchSpec } from "@cotal-ai/core";
import { endingBytes, EndingNote, flushEndingDirectory, readRunEnding, retireRunEnding, updateRunEnding, type RunEnding, type RunEndingTarget } from "@cotal-ai/seat";
import { bootIdentity, defaultStartToken, seatRecordPath, spaceSegment } from "@cotal-ai/workspace";
import { readOwnedPrivateFileBytes } from "./owned-private-file.js";
import { processHost } from "./runtime/stopped-processes.js";

export const runEnding = Symbol("runEnding");
export const UNSAVED_STOP = "the stop was sent, but its ending could not be saved and it may start again after a computer restart";
export const beforeRecoverySpawn = Symbol("beforeRecoverySpawn");
export type EndingLaunch = LaunchSpec & {
  [runEnding]?: RunEndingTarget;
  /** After connector retention, refresh authority and return the synchronous claim and placement step. */
  [beforeRecoverySpawn]?: () => Promise<() => void>;
};
const handleEndings = new WeakMap<AgentHandle, RunEndingTarget>();
const processBoundHandles = new WeakSet<AgentHandle>();

export function trackSeatEnding(handle: AgentHandle, target: RunEndingTarget | undefined): void {
  if (!target) return;
  handleEndings.set(handle, target);
  try {
    const start = defaultStartToken(process.pid);
    if (start) updateRunEnding(target, (row) => ({ ...row,
      // Taking custody does not prove that the earlier Manager saw this execution.
      confirmed: undefined,
      manager: { pid: process.pid, start, processBound: hasProcessBoundEnding(handle) || (handle.kind === "pty" && !handle.release) },
    }));
  } catch { /* An observer without a current process occurrence leaves the run alone. */ }
}

export function seatEndingOf(handle: AgentHandle): RunEndingTarget | undefined {
  return handleEndings.get(handle);
}

/** The causes of a stop that ends its agent for good. Every other cause leaves the agent to go on: a sleep and the stop
 *  before an update keep it, and a cause that is not listed proves no request to end it. */
const FINAL_STOP_CAUSES: ReadonlySet<string> = new Set([
  "stopped-requested", "stopped-self", "stopped-reap", "stopped-shutdown", "stopped-once",
  "held-seat-stop", "asleep-seat-stop", "stopped-agent-finish", "delegated-retirement",
]);

export function stoppedForGood(row: RunEnding): boolean {
  return row.state === "requested" && row.cause !== undefined && FINAL_STOP_CAUSES.has(row.cause);
}

/** Note a stop before it is sent. A cause that is meant for good replaces one that is not, never the other way round: a
 *  person can stop an agent whose sleep did not complete. Unconfirmed while the note still names the earlier cause. */
export function requestStop(target: RunEndingTarget | undefined, cause: string): EndingNote {
  const note = EndingNote.requested(target, cause);
  if (!target || !note.confirmed || !FINAL_STOP_CAUSES.has(cause)) return note;
  try {
    updateRunEnding(target, (row) => stoppedForGood(row) ? row : { ...row, state: "requested", cause });
  } catch {
    // A note that could not be written is removed, and then nothing names another cause.
    if (existsSync(target.path)) return EndingNote.requested(undefined, cause);
  }
  return note;
}

/** Note that a run goes on after a stop that was not meant for good. The note is rewritten in place: the seat's
 *  custodian reads this file before it admits a Manager, and ends a program whose note asks for a stop. */
export function reopenSeatEnding(target: RunEndingTarget): boolean {
  try {
    return updateRunEnding(target, (row) => {
      if (row.state !== "requested" || stoppedForGood(row)) return row;
      const { cause: _cause, ...open } = row;
      return { ...open, state: "running", at: Date.now() };
    }).state === "running";
  } catch { return false; }
}

export function observedSeatEndAt(handle: AgentHandle, fallback: number): number {
  const target = seatEndingOf(handle);
  if (target) {
    try {
      const ending = readRunEnding(target.path);
      if (ending.runId === target.runId && ending.state !== "running") return ending.at;
    } catch { /* The current observation is the earliest evidence available. */ }
  }
  return fallback;
}

/** Local execution boundary; the public Runtime interface stays unchanged. */
export function stopSeatRun(handle: AgentHandle, ending: EndingNote, graceful: boolean): boolean {
  handle.stop({ graceful });
  return ending.confirmed;
}

export function markProcessBound<T extends AgentHandle>(handle: T): T {
  processBoundHandles.add(handle);
  return handle;
}
export function hasProcessBoundEnding(handle: AgentHandle): boolean { return processBoundHandles.has(handle); }

function directory(space: string, instanceId: string, lifecycleUid: string): string[] {
  return [".cotal", "seat-endings", spaceSegment(space), assertLifecycleToken(instanceId), assertLifecycleToken(lifecycleUid)];
}

function digest(path: string): string | null {
  const bytes = readOwnedPrivateFileBytes(path);
  return bytes ? createHash("sha256").update(bytes).digest("hex") : null;
}

/** Reserve the stop note before giving a launch to its runtime. An unrecordable run isn't a
 * recovery source; this does not change ordinary admission or the ability to run a seat. */
export function beginSeatEnding(root: string, space: string, instanceId: string, lifecycleUid: string, once: boolean): RunEndingTarget | undefined {
  try {
    const boot = bootIdentity(), host = processHost();
    if (!boot || !host) return;
    const segments = directory(space, instanceId, lifecycleUid);
    const dir = ensureDirNoSymlink(root, ...segments);
    const runId = mintLifecycleUid();
    const path = join(dir, `${runId}.json`);
    writeSecretFileCreateOnly(path, endingBytes({ version: 1, lifecycleUid, instanceId, runId, boot, host, once,
      recordDigest: null, state: "running", at: Date.now() }));
    const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    if (process.platform !== "win32") {
      let folder = dir;
      for (let depth = segments.length; depth >= 0; depth--) {
        flushEndingDirectory(folder);
        folder = dirname(folder);
      }
    }
    if (readRunEnding(path).runId === runId) return { path, runId };
  } catch { /* No recovery authority came from a partial reservation. */ }
}

export function bindSeatEnding(
  target: RunEndingTarget | undefined, root: string, space: string, name: string, lifecycleUid: string,
  refresh?: { previousDigest: string; written: string }, initialRecoveryBoot?: string,
): void {
  if (!target) return;
  try {
    if (!realDirNoSymlink(root, ".cotal", "seat-records", space)) return;
    const bytes = readOwnedPrivateFileBytes(seatRecordPath(root, space, name));
    if (!bytes || (refresh && !bytes.equals(Buffer.from(refresh.written)))) return;
    const seat = JSON.parse(bytes.toString("utf8"));
    if (seat?.agent?.identity?.lifecycleUid !== lifecycleUid) return;
    const recordDigest = createHash("sha256").update(bytes).digest("hex");
    updateRunEnding(target, (row) => {
      if (row.lifecycleUid !== lifecycleUid || row.instanceId !== seat.instanceId) return row;
      if (refresh && row.recordDigest !== refresh.previousDigest) return row;
      // Publish the first unclaimed wait with the digest, before startup can yield to another Manager.
      if (initialRecoveryBoot && !row.recovery && row.state !== "requested" && seat.state === "asleep" &&
          seat.stopped?.reason === "host-restarted") {
        return { ...row, recordDigest, recovery: { state: "waiting", boot: initialRecoveryBoot, claimed: false, childStarted: false } };
      }
      return { ...row, recordDigest, confirmed: row.recordDigest === recordDigest ? row.confirmed : undefined };
    });
  } catch { /* A missing or mismatched digest cannot permit automatic recovery. */ }
}

/** The digest ties an ending to a particular Manager record, even across a downgrade. Never select
 * arbitrarily when two run files both name those bytes. */
export function matchingSeatEnding(root: string, space: string, name: string, instanceId: string, lifecycleUid: string):
  { target: RunEndingTarget; row: RunEnding } | undefined {
  try {
    const dir = realDirNoSymlink(root, ...directory(space, instanceId, lifecycleUid));
    if (!dir || !realDirNoSymlink(root, ".cotal", "seat-records", space)) return;
    const recordDigest = digest(seatRecordPath(root, space, name)), host = processHost();
    if (!recordDigest || !host) return;
    const matches = [];
    for (const entry of readdirSync(dir)) {
      if (!/^[a-z0-9]{26,32}\.json$/.test(entry)) continue;
      const path = join(dir, entry);
      try {
        const row = readRunEnding(path);
        if (row.recordDigest === recordDigest && row.host === host && row.instanceId === instanceId &&
            row.lifecycleUid === lifecycleUid && entry === `${row.runId}.json`)
          matches.push({ target: { path, runId: row.runId }, row });
      } catch { return; } // A second matching run cannot be ruled out.
    }
    if (matches.length === 1) return matches[0];
  } catch { /* No readable ending state for this run. */ }
}

export function retireSeatEndings(root: string, space: string, instanceId: string, lifecycleUid: string): void {
  try {
    const dir = realDirNoSymlink(root, ...directory(space, instanceId, lifecycleUid));
    if (!dir) return;
    for (const entry of readdirSync(dir)) {
      if (!/^[a-z0-9]{26,32}\.json$/.test(entry)) continue;
      const path = join(dir, entry);
      try {
        const row = readRunEnding(path);
        if (row.instanceId === instanceId && row.lifecycleUid === lifecycleUid && entry === `${row.runId}.json`)
          retireRunEnding({ path, runId: row.runId });
      } catch { /* An unreadable or foreign file is not proof of ownership. */ }
    }
    try { rmdirSync(dir); } catch { /* A remaining or newly created record owns the directory. */ }
  } catch { /* A leftover ending never holds a seat's name. */ }
}
