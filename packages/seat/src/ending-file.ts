import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { lockExclusiveNb } from "./host.js";

const SIZE = 4096;
const states = ["running", "requested", "shutdown", "unexplained"] as const;
export type EndingState = typeof states[number];

const refusalReasons = [
  "off", "setting-unreadable", "stop-requested", "end-not-explained", "record-missing", "one-task",
  "conversation-not-reopenable", "former-run-not-proved-ended", "authority-ended", "authority-unreadable",
  "deadline-passed", "permission-hold", "other-manager", "no-room", "restarted-again", "failed",
] as const;

type RecoveryDecision =
  | { boot: string; state: "waiting"; claimed: false; childStarted: false }
  | { boot: string; state: "claimed" }
  | { boot: string; state: "not-started"; reason: typeof refusalReasons[number] };

function validDecision(value: RecoveryDecision): boolean {
  if (typeof value?.boot !== "string" || !value.boot || value.boot.length > 128) return false;
  if (value.state === "waiting") return value.claimed === false && value.childStarted === false && Object.keys(value).length === 4;
  if (value.state === "claimed") return Object.keys(value).length === 2;
  return value.state === "not-started" && refusalReasons.includes(value.reason) && Object.keys(value).length === 3;
}

export interface RunEnding {
  version: 1;
  lifecycleUid: string;
  instanceId: string;
  runId: string;
  boot: string;
  host: string;
  once: boolean;
  manager?: { pid: number; start: string; processBound: boolean };
  recordDigest: string | null;
  /** A post-readiness observation of this run and its live record. Never evidence of how the run ended. */
  confirmed?: { version: 1; liveDigest: string };
  /** Recovery decisions describe this run only. They never replace its observed ending or a Stop. */
  recovery?: RecoveryDecision;
  state: EndingState;
  at: number;
  cause?: string;
}

export type RunEndingTarget = { path: string; runId: string };
class DifferentRunEnding extends Error {}
class BusyRunEnding extends Error {}

function parse(bytes: Buffer): RunEnding {
  if (bytes.length !== SIZE) throw new Error("invalid ending file length");
  const row: RunEnding = JSON.parse(bytes.toString("utf8"));
  if (row?.version !== 1 || !states.includes(row.state) || !Number.isSafeInteger(row.at) || row.at < 0 ||
      ![row.lifecycleUid, row.runId, row.instanceId].every((v) => typeof v === "string" && /^[a-z0-9]{26,32}$/.test(v)) ||
      typeof row.boot !== "string" || !row.boot || typeof row.host !== "string" || !/^[a-f0-9]{64}$/.test(row.host) ||
      typeof row.once !== "boolean" || (row.recordDigest !== null && (typeof row.recordDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.recordDigest))) ||
      (row.manager !== undefined && (!Number.isSafeInteger(row.manager?.pid) || row.manager.pid <= 1 ||
        typeof row.manager.start !== "string" || !row.manager.start || typeof row.manager.processBound !== "boolean")) ||
      (row.confirmed !== undefined && (row.confirmed?.version !== 1 || Object.keys(row.confirmed).length !== 2 ||
        typeof row.confirmed.liveDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.confirmed.liveDigest))) ||
      (row.recovery !== undefined && !validDecision(row.recovery)) ||
      (row.cause !== undefined && (typeof row.cause !== "string" || !/^[a-z0-9-]{1,64}$/.test(row.cause))))
    throw new Error("invalid ending file");
  return row;
}

export function endingBytes(row: RunEnding): Buffer {
  const body = Buffer.from(`${JSON.stringify(row)}\n`);
  if (body.length > SIZE) throw new Error("ending file exceeds its reservation");
  const bytes = Buffer.alloc(SIZE, 0x20);
  body.copy(bytes);
  return bytes;
}

function checkFile(fd: number): void {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== SIZE ||
      (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)))
    throw new Error("the ending file is not a private reserved file");
}

export function readRunEnding(path: string): RunEnding {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { checkFile(fd); return parse(readFileSync(fd)); }
  finally { closeSync(fd); }
}

/** Update the preallocated bytes without truncating or needing a second file on a full disk. */
export function updateRunEnding(target: RunEndingTarget, update: (row: RunEnding) => RunEnding): RunEnding {
  const fd = openSync(target.path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkFile(fd);
    if (!lockExclusiveNb(fd)) throw new BusyRunEnding("the ending file has another writer");
    const row = parse(readFileSync(fd));
    if (row.runId !== target.runId) throw new DifferentRunEnding("the ending file belongs to another run");
    const next = update(row);
    if (next !== row) {
      const bytes = endingBytes(next);
      if (writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error("the ending file was not fully written");
    }
    fsyncSync(fd);
    const observed = readRunEnding(target.path);
    if (JSON.stringify(observed) !== JSON.stringify(next)) throw new Error("the ending file changed before readback");
    return observed;
  } finally { closeSync(fd); }
}

export function flushEndingDirectory(dir: string): void {
  if (process.platform === "win32") throw new Error("a removed ending file cannot be flushed on Windows");
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** A note that says a run has ended is wrong while its program is alive. It says "running" again, or it is removed, so
 *  that no later start rests on it. */
export function correctEndedNote(target: RunEndingTarget): void {
  try {
    updateRunEnding(target, (row) => {
      if (row.state === "running" || row.state === "requested") return row;
      const { cause: _cause, ...open } = row;
      return { ...open, state: "running", at: Date.now() };
    });
  } catch (error) {
    if (error instanceof DifferentRunEnding || error instanceof BusyRunEnding) return;
    try { removeRunEnding(target); } catch { /* A note that can be neither read nor removed starts nothing. */ }
  }
}

/** A reservation may be torn after a failed in-place write. Its unique run path still belongs to
 * this run. Remove only a private regular file, and do not claim a durable removal without proof. */
export function removeRunEnding(target: RunEndingTarget): void {
  if (process.platform === "win32") throw new Error("a removed ending file cannot be flushed on Windows");
  unlinkRunEnding(target);
}

/** Terminal retirement already made the lifecycle unrecoverable; only the leftover file is removed. */
export function retireRunEnding(target: RunEndingTarget): void {
  unlinkRunEnding(target);
}

function unlinkRunEnding(target: RunEndingTarget): void {
  let fd: number;
  try { fd = openSync(target.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (process.platform !== "win32") flushEndingDirectory(dirname(target.path));
    if (lstatSync(target.path, { throwIfNoEntry: false }) !== undefined) throw new Error("the ending file appeared during removal");
    return;
  }
  try {
    checkFile(fd);
    if (!lockExclusiveNb(fd)) throw new Error("the ending file has another writer");
    let row: RunEnding | undefined;
    try { row = parse(readFileSync(fd)); } catch { /* A torn write can invalidate this reservation. */ }
    if (row && row.runId !== target.runId) throw new DifferentRunEnding("the ending file belongs to another run");
    const atPath = lstatSync(target.path), opened = fstatSync(fd);
    if (atPath.dev !== opened.dev || atPath.ino !== opened.ino) throw new Error("the ending file changed before removal");
    unlinkSync(target.path);
    if (process.platform !== "win32") flushEndingDirectory(dirname(target.path));
    if (lstatSync(target.path, { throwIfNoEntry: false }) !== undefined) throw new Error("the ending file remained after removal");
  } finally { closeSync(fd); }
}

/** The only note constructor. Senders can require this evidence before acting on a run. */
export class EndingNote {
  private constructor(
    readonly kind: "requested" | "ended-unasked" | "already-ended",
    private readonly recorded: boolean,
  ) {}

  static requested(target: RunEndingTarget | undefined, cause: string): EndingNote {
    if (!target) return new EndingNote("requested", false);
    try {
      updateRunEnding(target, (row) => row.state === "requested" ? row : { ...row, state: "requested", at: Date.now(), cause });
    } catch (error) {
      if (error instanceof DifferentRunEnding || error instanceof BusyRunEnding) return new EndingNote("requested", false);
      try { removeRunEnding(target); } catch { return new EndingNote("requested", false); }
    }
    return new EndingNote("requested", true);
  }

  static unasked(target: RunEndingTarget | undefined, state: "unexplained" | "shutdown", cause: string, at: number): EndingNote {
    if (!target) return new EndingNote("ended-unasked", false);
    try {
      updateRunEnding(target, (row) => row.state === "running" || (row.state === "unexplained" && cause === "failed-replacement" && at < row.at)
        ? { ...row, state, cause, at } : row);
      return new EndingNote("ended-unasked", true);
    } catch { return new EndingNote("ended-unasked", false); }
  }

  static alreadyEnded(): EndingNote { return new EndingNote("already-ended", true); }

  /** The run never had a reservation that could permit recovery. */
  static unrecordedRequest(): EndingNote { return new EndingNote("requested", true); }

  get confirmed(): boolean { return this.recorded; }
}
