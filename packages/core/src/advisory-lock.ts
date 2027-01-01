import { execFileSync } from "node:child_process";
import { linkSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { createPrivateRecord } from "./secret-fs.js";
import { WaitBudget } from "./wait-budget.js";
import { processStatFields } from "./proc-stat.js";

/**
 * A machine-local, crash-safe advisory file lock, shared by every serialized workstation mutation
 * (the `cotal ext` add/remove path, the built-in-connector seeding reconcile, and the materialize
 * read-side probe). One primitive so ownership, liveness, and reclaim are decided identically
 * everywhere.
 *
 * Correctness rests on two invariants that together defeat the empty-lock and reclaim-ABA races:
 *
 *  1. **No canonical lock is ever visible before its complete owner record.** The owner JSON is
 *     written to a unique temp file and `link()`ed onto the canonical path — an atomic create-if-absent
 *     that either publishes the fully-written record or fails `EEXIST`. There is no `mkdir`-then-write
 *     window a racer could misread as stale, and the canonical file is immutable once created (nobody
 *     rewrites it; it is only removed by a reclaimer).
 *  2. **Reclaim is serialized by a sentinel.** A stale lock is removed only by the process that first
 *     wins a `.reclaim` sentinel (same atomic `link` claim). While it holds the sentinel it re-checks
 *     the exact owner+inode and unlinks ONLY that generation, then releases. Because the canonical file
 *     blocks any new publish while it exists, no `inspect→unlink` can ever target a later generation,
 *     and two reclaimers can never both remove. A dead sentinel holder is fail-loud (manual cleanup),
 *     never a recursive unsafe reclaim.
 *
 * A live PID keeps the lock unless comparable start times prove reuse. When either start time is
 * unavailable, the waiter has its ordinary time limit.
 */

/** The fully-written owner record published inside the canonical lock file. */
export interface LockOwner {
  readonly pid: number;
  /** Best-effort process-start token (PID-reuse guard); absent where the OS makes it unobtainable. */
  readonly start?: string;
  /** Per-acquire nonce: release only removes a lock still carrying it (defeats reclaim-then-release). */
  readonly nonce: string;
  /** Acquire time (epoch ms) — diagnostic. */
  readonly ts: number;
  /** Human label naming the holder in contention errors (e.g. "connector reconcile"). */
  readonly label?: string;
}

export type LockInspection =
  | { readonly state: "absent" }
  | { readonly state: "stale" }
  | { readonly state: "active"; readonly owner: LockOwner };

export interface HeldLock {
  readonly nonce: string;
  release(): void;
}

export interface AcquireOptions {
  /** Naming the holder in a contention error. */
  readonly label?: string;
  /** Max ms to wait on a live holder before failing loud (default 300000). */
  readonly waitMs?: number;
  /** Poll interval while waiting (default 200). */
  readonly pollMs?: number;
  /** Called once before the first wait on a live holder or reclaimer. */
  readonly onWait?: () => void;
  /** The loud error thrown when the wait bound elapses with the lock still live-held. */
  readonly onTimeout?: (owner: LockOwner) => Error;
  /** A budget the caller shares across several waits. Each pause of this wait is charged to it too, and
   *  the wait stops when either it or `waitMs` is spent, so waits in sequence never exceed it together. */
  readonly budget?: WaitBudget;
}

/** The default error when the wait bound elapses with the lock still live-held. It carries what a
 *  caller needs to explain the wait: the lock, the live record in the way, and whether that record is a
 *  holder of the lock itself or a reclaimer holding its `.reclaim` sentinel over a stale record. Its
 *  name stays `Error` and its fields are not enumerable, so printing or serializing it shows what the
 *  plain error it replaces showed. */
export class LockTimeoutError extends Error {
  declare readonly path: string;
  declare readonly owner: LockOwner;
  declare readonly reclaiming: boolean;
  declare readonly waitMs: number;
  constructor(message: string, path: string, owner: LockOwner, reclaiming: boolean, waitMs: number) {
    super(message);
    Object.defineProperties(this, { path: { value: path }, owner: { value: owner }, reclaiming: { value: reclaiming }, waitMs: { value: waitMs } });
  }
}

/** Thrown when a lock's `.reclaim` sentinel is held by no running process: a reclaim was interrupted,
 *  and taking the sentinel over could race another reclaimer, so a person removes it. `path` is the
 *  lock the sentinel guards. Like {@link LockTimeoutError}, its name stays `Error` and its field is not
 *  enumerable, so it prints and serializes as the plain error it replaces. */
export class LockReclaimError extends Error {
  declare readonly path: string;
  constructor(message: string, path: string) {
    super(message);
    Object.defineProperties(this, { path: { value: path } });
  }
}

/** A best-effort, OS-cheap process-start token used ONLY to detect PID reuse. Undefined ⇒ the check
 *  is skipped for that platform and the bounded wait is the sole backstop (never a hard dependency). */
export function processStartToken(pid: number): string | undefined {
  // This reader is polled by the advisory lock, so it must stay cheap. Windows has no cheap STABLE
  // token here: `/proc` is absent and a `ps` on PATH (MSYS/Git) returns inconsistent output between
  // calls, which would make the SAME live lock read differently from the acquirer vs a reader and be
  // misjudged stale. Return undefined so a live PID keeps the lock active/unknown (bounded-wait is the
  // backstop) rather than a false reclaim. Teardown identity pinning does NOT use this function on
  // win32; see `win32ProcessCreationToken` in pid.ts (#1437).
  if (process.platform === "win32") return undefined;
  // Linux: field 22 (starttime) is index 19 after comm.
  if (process.platform === "linux") return processStatFields(pid)?.[19];
  try {
    // Keep the local spelling for callers that compare it with their own saved records.
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

type StoredOwner = LockOwner & { readonly darwinStartMs?: number };

/** A service and a terminal can see the same start in different languages and time zones. */
function darwinStartMs(pid: number): number | undefined {
  try {
    const start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"], timeout: 2_000, env: { LC_ALL: "C", TZ: "UTC" },
    }).trim();
    const ms = Date.parse(`${start} UTC`);
    return Number.isFinite(ms) ? ms : undefined;
  } catch { return undefined; }
}

/** Store the Mac start alongside the local text that older readers expect. */
export function macStartEvidence(pid: number): { darwinStartMs?: number } {
  return process.platform === "darwin" ? { darwinStartMs: darwinStartMs(pid) } : {};
}

/** Compare a running PID's start. Only false proves reuse. An old Mac display can differ for the same process. */
export function processStartMatches(pid: number, stored: string | undefined, utcMs?: number, observed?: string): boolean | undefined {
  if (process.platform === "darwin" && utcMs !== undefined) {
    if (!Number.isSafeInteger(utcMs) || utcMs <= 0) return undefined;
    const current = darwinStartMs(pid);
    return current === undefined ? undefined : current === utcMs;
  }
  if (stored === undefined) return undefined;
  const current = observed ?? processStartToken(pid);
  if (current === undefined || (process.platform === "darwin" && current !== stored)) return undefined;
  return current === stored;
}

function ownerIdentity(): Omit<StoredOwner, "ts" | "nonce" | "label"> {
  return { pid: process.pid, start: processStartToken(process.pid), ...macStartEvidence(process.pid) };
}

/** Sleep synchronously without spawning a process (safe inside a sync acquire loop). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true; // another user's live process
    throw e;
  }
}

function readOwner(path: string): { owner?: StoredOwner; ino?: number } | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    // A directory (EISDIR) or an unreadable file (EACCES/EPERM) where a lock file belongs is not a
    // holder we can reason about — fail loud fast, never busy-spin trying to reclaim it.
    if (code === "EISDIR" || code === "EACCES" || code === "EPERM")
      throw new Error(`advisory lock path ${path} is unreadable (${code}) - remove the stray file or directory there and retry`);
    throw e;
  }
  let ino: number | undefined;
  try {
    ino = statSync(path).ino;
  } catch {
    /* raced removal */
  }
  try {
    return { owner: JSON.parse(raw) as StoredOwner, ino };
  } catch {
    return { ino }; // torn/legacy content
  }
}

/** Inspect a lock file: absent, stale (dead/aborted owner or torn record), or active with the owner. */
export function inspectLock(path: string): LockInspection {
  const inspection = inspectLockSnapshot(path);
  return inspection.state === "active"
    ? { state: "active", owner: inspection.owner }
    : { state: inspection.state };
}

/** Keep the verdict and the inode from the same owner read together for generation-pinned reclaim. */
function inspectLockSnapshot(path: string): LockInspection & { readonly ino?: number } {
  const found = readOwner(path);
  if (found === undefined) return { state: "absent" };
  const { owner, ino } = found;
  if (
    !owner ||
    typeof owner.pid !== "number" ||
    !Number.isInteger(owner.pid) ||
    owner.pid <= 0 ||
    typeof owner.nonce !== "string"
  ) {
    return { state: "stale", ino };
  }
  if (!pidAlive(owner.pid)) return { state: "stale", ino };
  if (process.platform === "darwin") {
    // An older record has only local text. A difference there cannot prove PID reuse.
    if (processStartMatches(owner.pid, undefined, owner.darwinStartMs) === false) return { state: "stale", ino };
  } else if (owner.start !== undefined) {
    const fields = process.platform === "linux" ? processStatFields(owner.pid) : undefined;
    const now = process.platform === "linux" ? fields?.[19] : processStartToken(owner.pid);
    // Linux keeps zombies addressable by kill(pid, 0). Judge state and identity from one snapshot.
    if (now === owner.start && fields?.[0] === "Z") return { state: "stale", ino };
    if (now !== undefined && now !== owner.start) return { state: "stale", ino };
  }
  return { state: "active", owner, ino };
}

/** Publish `content` at `path` iff nothing is there — atomic (temp write + hard link). Returns true on
 *  success, false if the path already exists. */
function publishAtomic(path: string, content: string): boolean {
  const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  createPrivateRecord(tmp, content);
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* best-effort temp cleanup */
    }
  }
}

/** Serialized reclaim of a stale canonical lock at `path`, via a `.reclaim` sentinel that only one
 *  reclaimer can hold. Under the sentinel the exact stale generation is re-confirmed and removed. A
 *  live sentinel is contention: its owner is returned so the caller can wait for it; a dead sentinel
 *  holder fails loud (never a recursive unsafe reclaim). */
function reclaimStale(path: string, inspectedIno: number | undefined): LockOwner | undefined {
  const sentinel = `${path}.reclaim`;
  const mine = JSON.stringify({ ...ownerIdentity(), nonce: randomBytes(8).toString("hex"), ts: Date.now() });
  if (!publishAtomic(sentinel, mine)) {
    // Lost the sentinel race. Only a STALE (dead-owner) sentinel is fail-loud — a live one is a
    // reclaim in progress and an absent one is a reclaim that just finished; both mean "let the acquire
    // loop retry", never "proceed to unlink" (an EEXIST loser must not fall through to remove G1).
    const reclaimer = inspectLock(sentinel);
    if (reclaimer.state === "stale")
      throw new LockReclaimError(
        `a lock reclaim was interrupted and its sentinel remains (${sentinel}) - if no cotal process is running, remove it and retry`,
        path,
      );
    if (reclaimer.state === "active") return reclaimer.owner;
    refuseDanglingLink(sentinel);
    // Without a link, absent is a transient race: the winning reclaimer just released the sentinel.
    return; // absent: the sentinel was released, retry now
  }
  try {
    // Under the sentinel the canonical file is immutable (publish is blocked while it exists), so a
    // re-inspect that is still stale AND the same inode is exactly the generation we set out to reclaim.
    const inspection = inspectLockSnapshot(path);
    if (inspection.state !== "stale") return; // already gone or reacquired under us
    if (inspectedIno !== undefined && inspection.ino !== undefined && inspection.ino !== inspectedIno) return; // a different generation
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  } finally {
    try {
      unlinkSync(sentinel);
    } catch {
      /* released */
    }
  }
}

interface Attempt {
  readonly path: string;
  readonly nonce: string;
  readonly content: string;
}

function newAttempt(path: string, opts: AcquireOptions): Attempt {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const nonce = randomBytes(12).toString("hex");
  const owner: StoredOwner = {
    ...ownerIdentity(),
    nonce,
    ts: Date.now(),
    ...(opts.label ? { label: opts.label } : {}),
  };
  return { path, nonce, content: `${JSON.stringify(owner)}\n` };
}

/** What one non-blocking try-acquire/reclaim attempt found. `retry` means the state changed under us (a
 *  lock was released, or this attempt reclaimed a stale one) and the next attempt needs no wait. `held`
 *  is a live holder; `reclaiming` is a live reclaimer holding the `.reclaim` sentinel over a stale record. */
type AttemptResult =
  | { readonly kind: "acquired"; readonly held: HeldLock }
  | { readonly kind: "retry" }
  | { readonly kind: "held"; readonly owner: LockOwner }
  | { readonly kind: "reclaiming"; readonly owner: LockOwner };

/** One try-acquire (publish), and when that fails one inspect-and-reclaim step. Never waits. The sync and
 *  async acquirers differ only in how they wait between attempts. */
function tryAcquireOnce({ path, nonce, content }: Attempt): AttemptResult {
  if (publishAtomic(path, content)) {
    let released = false;
    return {
      kind: "acquired",
      held: {
        nonce,
        release() {
          if (released) return;
          released = true;
          const found = readOwner(path);
          if (found?.owner?.nonce === nonce) {
            try {
              unlinkSync(path);
            } catch {
              /* already reclaimed */
            }
          }
        },
      },
    };
  }
  // Held — inspect and either wait (live) or reclaim (dead).
  const inspection = inspectLockSnapshot(path);
  if (inspection.state === "absent") {
    refuseDanglingLink(path);
    return { kind: "retry" }; // raced with a release
  }
  if (inspection.state === "stale") {
    const reclaimer = reclaimStale(path, inspection.ino);
    return reclaimer ? { kind: "reclaiming", owner: reclaimer } : { kind: "retry" };
  }
  return { kind: "held", owner: inspection.owner };
}

function refuseDanglingLink(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error(`advisory lock path ${path} is a symbolic link with an unreadable target - remove the stray link there and retry`);
}

/** Poll interval while a stale record is being reclaimed: short, because it ends as soon as the reclaimer is done. */
function reclaimPollMs(pollMs: number): number {
  return Math.min(pollMs, 50);
}

/**
 * Acquire the lock at `path`. Returns a handle whose {@link HeldLock.release} removes it (idempotent,
 * nonce-guarded). Reclaims a dead owner (serialized); waits up to `waitMs` on a live holder or a live
 * reclaimer, then throws. One budget bounds both waits, as in {@link acquireLockAsync}: a reclaimer
 * that never finishes used to hold a zero-wait acquisition, and this event loop, until it did (#3249).
 * The budget counts only the time spent pausing between tries ({@link WaitBudget}), so a computer that
 * sleeps during the wait does not spend it, and the last thing before a refusal is always a fresh try.
 */
export function acquireLock(path: string, opts: AcquireOptions = {}): HeldLock {
  const waitMs = opts.waitMs ?? 300000;
  const pollMs = opts.pollMs ?? 200;
  const attempt = newAttempt(path, opts);
  const budgets = opts.budget ? [new WaitBudget(waitMs, pollMs), opts.budget] : [new WaitBudget(waitMs, pollMs)];
  let waiting = false;

  for (;;) {
    const result = tryAcquireOnce(attempt);
    if (result.kind === "acquired") return result.held;
    if (result.kind === "retry") continue;
    const left = Math.min(...budgets.map((b) => b.remaining()));
    if (left <= 0) throw lockTimeoutError(path, opts, result, waitMs);
    if (!waiting) { waiting = true; opts.onWait?.(); }
    const pause = Math.min(result.kind === "reclaiming" ? reclaimPollMs(pollMs) : pollMs, left);
    const started = Date.now();
    sleepSync(pause);
    const ended = Date.now();
    for (const b of budgets) b.charge(pause, started, ended);
  }
}

function lockTimeoutError(path: string, opts: AcquireOptions, { kind, owner }: { kind: "held" | "reclaiming"; owner: LockOwner }, waitMs: number): Error {
  return opts.onTimeout?.(owner) ??
    new LockTimeoutError(
      `${opts.label ?? "a lock"} is held by a live process (pid ${owner.pid}) and did not release within ${Math.round(waitMs / 1000)}s - retry, or if it is wedged, remove ${path}`,
      path, owner, kind === "reclaiming", waitMs,
    );
}

/**
 * {@link acquireLock} for callers on a live event loop: every attempt is the same non-blocking
 * try-acquire/reclaim step, and the wait between attempts is an awaited timer, so timers, RPCs and
 * cancellation keep running while a live holder or a live reclaimer is outstanding. `opts.waitMs` is one
 * budget of paused time for the whole wait, whichever of the two is in the way.
 */
export async function acquireLockAsync(path: string, opts: AcquireOptions = {}): Promise<HeldLock> {
  return acquireAndUseLockAsync(path, opts, held => held);
}

/** Wait asynchronously, then run and release in the acquisition turn so synchronous users of
 * the same lock in this process cannot block the callback from running. */
export function withSynchronousLockAsync<T>(path: string, opts: AcquireOptions, body: () => T): Promise<T> {
  return acquireAndUseLockAsync(path, opts, held => {
    try { return body(); }
    finally { held.release(); }
  });
}

async function acquireAndUseLockAsync<T>(path: string, opts: AcquireOptions, use: (held: HeldLock) => T): Promise<T> {
  const waitMs = opts.waitMs ?? 300000;
  const pollMs = opts.pollMs ?? 200;
  const attempt = newAttempt(path, opts);
  const budgets = opts.budget ? [new WaitBudget(waitMs, pollMs), opts.budget] : [new WaitBudget(waitMs, pollMs)];
  let waiting = false;

  for (;;) {
    const result = tryAcquireOnce(attempt);
    if (result.kind === "acquired") return use(result.held);
    if (result.kind === "retry") continue;
    const left = Math.min(...budgets.map((b) => b.remaining()));
    if (left <= 0) throw lockTimeoutError(path, opts, result, waitMs);
    if (!waiting) { waiting = true; opts.onWait?.(); }
    const pause = Math.min(result.kind === "reclaiming" ? reclaimPollMs(pollMs) : pollMs, left);
    const started = Date.now();
    await new Promise<void>((resolve) => setTimeout(resolve, pause));
    const ended = Date.now();
    for (const b of budgets) b.charge(pause, started, ended);
  }
}

/** True when a live process currently holds the lock at `path` (used by read-side probes). */
export function lockIsActive(path: string): boolean {
  return inspectLock(path).state === "active";
}

/** The owning PID of a live lock at `path`, else undefined (used for diagnostics). */
export function liveLockOwnerPid(path: string): number | undefined {
  const found = inspectLock(path);
  return found.state === "active" ? found.owner.pid : undefined;
}

/** Force-remove a lock path and any reclaim sentinel (operator recovery for a wedged lock). */
export function breakLock(path: string): void {
  rmSync(path, { force: true });
  rmSync(`${path}.reclaim`, { force: true });
}
