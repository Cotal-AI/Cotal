/**
 * The local note of released runs one manager is still retrying. The next boot of that same manager
 * reads it and continues those retries. The note is this process's own bookkeeping, not a run record.
 * It lives under the space's own directory, so another space on the same root never reads it.
 */
import { createPrivateRecord, hardenPrivate, rejectionText } from "@cotal-ai/core";
import { closeSync, constants, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
  /** The file was read, but its contents were not a JSON note list. */
  readonly corrupt: boolean;
}

/** The space directory that holds this manager's note of released runs it is still retrying. */
export function interruptedRunRecoveryDir(root: string, space: string): string {
  return join(root, ".cotal", spaceSegment(space));
}

function interruptedRunRecoveryPath(dir: string): string {
  return join(dir, "interrupted-run-recovery.json");
}

export function readInterruptedRunRecovery(dir: string): InterruptedRunRecoveryRead {
  let contents: string;
  try {
    contents = readFileSync(interruptedRunRecoveryPath(dir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { notes: [], dropped: 0, corrupt: false };
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { notes: [], dropped: 0, corrupt: true };
  }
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

function prepareInterruptedRunRecoveryDir(dir: string): void {
  // Harden only a newly created directory so an update cannot override a loss of access.
  if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) hardenPrivate(dir, "dir");
}

export function writeInterruptedRunRecovery(dir: string, rows: readonly InterruptedRunRecovery[]): void {
  if (rows.length > 0) prepareInterruptedRunRecoveryDir(dir);
  writeInterruptedRunRecoveryInDir(dir, rows);
}

function writeInterruptedRunRecoveryInDir(dir: string, rows: readonly InterruptedRunRecovery[]): void {
  const path = interruptedRunRecoveryPath(dir);
  if (rows.length === 0) {
    try { unlinkSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return;
  }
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
  write: writeInterruptedRunRecoveryInDir,
};

/** Read the note, change it, and write it back while holding the directory lock. A second process
 *  waits for the same lock, so the two updates cannot drop each other's rows. */
export async function updateInterruptedRunRecovery(dir: string, change: (read: InterruptedRunRecoveryRead) => readonly InterruptedRunRecovery[]): Promise<InterruptedRunRecoveryRead> {
  prepareInterruptedRunRecoveryDir(dir);
  const release = await lockInterruptedRunRecovery(dir);
  try {
    const read = readInterruptedRunRecovery(dir);
    interruptedRunRecoveryStore.write(dir, change(read));
    return read;
  } finally {
    release();
  }
}

/** Load the notes still eligible for recovery at boot and remove corrupt or expired entries. */
export async function pendingInterruptedRecovery(dir: string, log: (line: string) => void): Promise<InterruptedRunRecovery[]> {
  const now = Date.now();
  const live = (read: InterruptedRunRecoveryRead) => read.notes.filter((row) => row.until > now);
  let first: InterruptedRunRecoveryRead;
  try {
    first = readInterruptedRunRecovery(dir);
  } catch (error) {
    log(`! automatic recovery could not read its note of released runs: ${rejectionText(error)}`);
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

/** An exclusive create, so a second process waits. The file names its holder, and a release deletes
 *  it only while that name is still there. A file left by a dead holder is replaced after a few
 *  seconds, which is long enough for the rewrite itself. */
async function lockInterruptedRunRecovery(dir: string): Promise<() => void> {
  const path = join(dir, "interrupted-run-recovery.lock");
  const token = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
      try { writeFileSync(fd, token); }
      catch (error) {
        closeSync(fd);
        try { unlinkSync(path); } catch { /* the create is this attempt's to undo */ }
        throw error;
      }
      closeSync(fd);
      return () => {
        try { if (readFileSync(path, "utf8") === token) unlinkSync(path); }
        catch { /* already released */ }
      };
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(path).mtimeMs >= 5_000) {
          unlinkSync(path);
          continue;
        }
      }
      catch { /* the holder released it between the check and the removal */ }
      if (Date.now() >= deadline) throw error;
      await delay(20);
    }
  }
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
