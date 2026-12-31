/**
 * The local note of released runs one manager is still retrying. The next boot of that same manager
 * reads it and continues those retries. The note is this process's own bookkeeping, not a run record.
 * It lives under the space's own directory, so another space on the same root never reads it.
 */
import { createPrivateRecord, inspectLock, mkSecretDir, processStartToken, rejectionText, WaitBudget } from "@cotal-ai/core";
import { randomBytes } from "node:crypto";
import { closeSync, constants, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spaceSegment } from "@cotal-ai/workspace";

export interface InterruptedRunRecovery {
  readonly runId: string;
  readonly timeout: string;
  readonly holder: string;
  readonly epoch: number;
  readonly fencingToken: number;
  readonly until: number;
}

/** A row the file held that was not a note. The caller logs it rather than dropping it silently. */
export interface InterruptedRunRecoveryRead {
  readonly notes: InterruptedRunRecovery[];
  readonly dropped: number;
  /** The file was read and is not a note list. */
  readonly corrupt: boolean;
}

/** The space directory that holds this manager's note of released runs it is still retrying. */
export function interruptedRunRecoveryDir(root: string, space: string): string {
  return join(root, ".cotal", spaceSegment(space));
}

function interruptedRunRecoveryPath(dir: string): string {
  return join(dir, "interrupted-run-recovery.json");
}

/** Throws when the file exists and cannot be read. Its notes may still be good, so nothing may be
 *  written over it. */
export function readInterruptedRunRecovery(dir: string): InterruptedRunRecoveryRead {
  let text: string;
  try { text = readFileSync(interruptedRunRecoveryPath(dir), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { notes: [], dropped: 0, corrupt: false };
    throw error;
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { /* not JSON, so not a note list either */ }
  if (!Array.isArray(raw)) return { notes: [], dropped: 0, corrupt: true };
  const notes: InterruptedRunRecovery[] = [];
  let dropped = 0;
  for (const row of raw) {
    const note = interruptedRunRecoveryRow(row);
    if (note === undefined) dropped += 1;
    else notes.push(note);
  }
  return { notes, dropped, corrupt: false };
}

function interruptedRunRecoveryRow(row: unknown): InterruptedRunRecovery | undefined {
  if (row === null || typeof row !== "object") return undefined;
  const note = row as Record<string, unknown>;
  if (typeof note.runId !== "string" || typeof note.timeout !== "string" || typeof note.holder !== "string") return undefined;
  if (![note.epoch, note.fencingToken, note.until].every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return undefined;
  return {
    runId: note.runId, timeout: note.timeout, holder: note.holder,
    epoch: note.epoch as number, fencingToken: note.fencingToken as number, until: note.until as number,
  };
}

export function writeInterruptedRunRecovery(dir: string, rows: readonly InterruptedRunRecovery[]): void {
  const path = interruptedRunRecoveryPath(dir);
  if (rows.length === 0) {
    try { unlinkSync(path); } catch { /* already gone */ }
    return;
  }
  mkSecretDir(dir);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    createPrivateRecord(tmp, `${JSON.stringify(rows)}\n`);
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* the temp was not created */ }
    throw error;
  }
}

export const interruptedRunRecoveryStore = {
  write: writeInterruptedRunRecovery,
};

/** Read the note, change it, and write it back while holding the directory lock. A second process
 *  waits for the same lock, so the two updates cannot drop each other's rows. */
export async function updateInterruptedRunRecovery(dir: string, change: (read: InterruptedRunRecoveryRead) => readonly InterruptedRunRecovery[]): Promise<InterruptedRunRecoveryRead> {
  mkSecretDir(dir);
  const release = await lockInterruptedRunRecovery(dir);
  try {
    const read = readInterruptedRunRecovery(dir);
    interruptedRunRecoveryStore.write(dir, change(read));
    return read;
  } finally {
    release();
  }
}

/** How long a lock file this process cannot attribute to a live holder is left alone: long enough for
 *  its writer to finish writing its record. */
const UNATTRIBUTED_GRACE_MS = 5_000;
const LOCK_POLL_MS = 20;

/** An exclusive create, so a second process waits. The file records its holder's pid and process start
 *  token, and a release deletes it only while that record is still there. A waiter removes the file only
 *  when that process has exited, never because of the file's age: a clock that jumped while the
 *  computer slept makes a live holder's file look old. The wait counts only the time it spent waiting. */
async function lockInterruptedRunRecovery(dir: string): Promise<() => void> {
  const path = join(dir, "interrupted-run-recovery.lock");
  const record = JSON.stringify({ pid: process.pid, start: processStartToken(process.pid), nonce: randomBytes(12).toString("hex") });
  const budget = new WaitBudget(5_000, LOCK_POLL_MS);
  for (;;) {
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
      try { writeFileSync(fd, record); }
      catch (error) {
        closeSync(fd);
        try { unlinkSync(path); } catch { /* the create is this attempt's to undo */ }
        throw error;
      }
      closeSync(fd);
      return () => {
        try { if (readFileSync(path, "utf8") === record) unlinkSync(path); }
        catch { /* already released */ }
      };
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      try { if (holderGone(path)) unlinkSync(path); }
      catch { /* the holder released it between the check and the removal */ }
      if (budget.remaining() <= 0) throw error;
      const started = Date.now();
      await delay(LOCK_POLL_MS);
      budget.charge(LOCK_POLL_MS, started, Date.now());
    }
  }
}

/** Whether the lock file at `path` belongs to a holder that has exited. A record this module wrote
 *  names its holder's pid and start token; an older Manager's file names only its pid, at the front of
 *  `pid.time.random`. A file that names a running pid is never removed. One that names no pid, or a
 *  pid without a start token, is removed only once its writer has had the grace to finish it. */
function holderGone(path: string): boolean {
  const content = readFileSync(path, "utf8");
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { parsed = undefined; }
  if (parsed !== null && typeof parsed === "object" && typeof (parsed as { nonce?: unknown }).nonce === "string")
    return inspectLock(path).state === "stale";
  const pid = /^(\d+)\./.exec(content)?.[1];
  if (pid !== undefined && processRuns(Number(pid))) return false;
  return Date.now() - statSync(path).mtimeMs > UNATTRIBUTED_GRACE_MS;
}

function processRuns(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The HTTP status a refusal carries. A rate-limit error can name it without a response body. */
export function recoveryHttpStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const status = (error as { status?: unknown }).status;
  if (typeof status !== "number" || !Number.isInteger(status)) return undefined;
  if (!("body" in error) && status !== 429) return undefined;
  return status;
}

/** How long a rate-limit refusal asked this retry to wait, in seconds, when it named a wait. */
export function recoveryRetryAfterSeconds(error: unknown): number | undefined {
  if (recoveryHttpStatus(error) !== 429) return undefined;
  const seconds = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
}

/** Runs this manager released and was still retrying when it stopped, inside the retry window. */
export async function pendingInterruptedRuns(dir: string | undefined, log: (line: string) => void): Promise<InterruptedRunRecovery[]> {
  if (dir === undefined) return [];
  const now = Date.now();
  const live = (read: InterruptedRunRecoveryRead) => read.notes.filter((row) => row.until > now);
  let first: InterruptedRunRecoveryRead;
  try { first = readInterruptedRunRecovery(dir); }
  catch (error) {
    log(`! automatic recovery could not read its note of released runs and left the file as it is: ${rejectionText(error)}. Resume a run that is still released with \`cotal run resume <runId>\``);
    return [];
  }
  const read = !first.corrupt && first.dropped === 0 && live(first).length === first.notes.length
    ? first
    : await updateInterruptedRunRecovery(dir, (current) => live(current)).catch((error: unknown) => {
      log(`! automatic recovery could not record its note: ${rejectionText(error)}`);
      return first;
    });
  if (read.corrupt) log("! automatic recovery could not read its note of released runs; those runs stay released. Resume one with `cotal run resume <runId>`");
  else if (read.dropped > 0) log(`! automatic recovery skipped ${read.dropped} unreadable note${read.dropped === 1 ? "" : "s"}; resume a run that is still released with \`cotal run resume <runId>\``);
  for (const row of read.notes) if (row.until <= now) log(`! run ${row.runId} is still released: its automatic recovery window ended while this manager was stopped. Resume it with \`cotal run resume ${row.runId}\``);
  return live(read);
}
