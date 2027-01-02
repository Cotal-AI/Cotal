import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, futimesSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync, constants, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { acquireLock, acquireLockAsync, inspectLock, processStartToken, WaitBudget, type AcquireOptions, type HeldLock } from "./advisory-lock.js";
import { macStartEvidence, processStartMatches, writeSecretFileAtomic } from "@cotal-ai/core";
import { readLocalRecordSource } from "./local-record-source.js";
import { extensionMutationLockPath } from "./extensions.js";
import { claimUpdateClosureAccess, claimUpdateClosureAccessAsync } from "./update-closure.js";
import { readWindowsBinding, windowsProcesses } from "./win32-process.js";

/** What npm does to the folder with the connectors, as its record names it. */
const EXTENSION_NPM = "extension npm mutation";
/** What npm does to its global folder during a self-update, as its record names it. */
const GLOBAL_INSTALL = "global install";
/** The lock waits' default poll interval, and so the grace of a budget they share. */
const LOCK_POLL_MS = 200;

function extensionUpdatePassLockPath(): string {
  return `${extensionMutationLockPath()}.update`;
}

export function extensionNpmMutationPath(): string {
  return `${extensionMutationLockPath()}.npm-child`;
}

/** Check a retained connector prefix under its caller-held writer before copying its npm-owned state. */
export function assertExtensionPrefixIdle(config: string): void {
  assertNoProcessMutation(join(config, ".extensions.lock.npm-child"), EXTENSION_NPM);
}

function canonicalGlobalRoot(root: string): string {
  mkdirSync(root, { recursive: true });
  return realpathSync(root);
}

function globalUpdateChildPath(root: string): string {
  return join(canonicalGlobalRoot(root), ".cotal-update-child");
}

/** The owner record stays immutable. Renewing updaters touch its inode without changing custody. */
export function claimGlobalNpmUpdateLock(root: string, opts: { waitMs?: number; renew?: boolean; onWait?: () => void; repairAmbiguous?: () => void } = {}): () => void {
  const waitMs = opts.waitMs ?? 0;
  const budget = new WaitBudget(waitMs, LOCK_POLL_MS);
  const canonicalRoot = canonicalGlobalRoot(root);
  const lock = join(canonicalRoot, ".cotal-update.lock");
  let held: HeldLock;
  let wait = waitMs;
  let announced = false;
  const retry = new Error();
  // The first attempt spends the shared budget; a renewed attempt is bounded by the holder's last touch
  // instead, so after a renewal the wait for the update child below has nothing left, as before.
  let renewed = false;
  for (;;) {
    try {
      held = acquireLock(lock, {
        label: "a global cotal-ai update",
        waitMs: wait,
        ...(renewed ? {} : { budget }),
        onWait: () => { if (!announced) { announced = true; opts.onWait?.(); } },
        onTimeout: owner => {
          if (opts.renew && waitMs > 0) {
            const current = inspectLock(lock);
            if (current.state === "active" && current.owner.nonce === owner.nonce) {
              const updated = lstatSync(lock, { throwIfNoEntry: false });
              const confirmed = inspectLock(lock);
              const now = Date.now();
              if (confirmed.state === "active" && confirmed.owner.nonce === owner.nonce && updated?.isFile() && updated.mtimeMs > owner.ts && updated.mtimeMs <= now) {
                wait = updated.mtimeMs + waitMs - now;
                if (wait > 0) { renewed = true; return retry; }
              }
            }
          }
          return new Error(`another cotal-ai update is using npm global root ${canonicalRoot} (pid ${owner.pid}) - retry once it finishes`);
        },
      });
      break;
    } catch (error) {
      if (error !== retry) throw error;
    }
  }
  let stopRenewing: (() => void) | undefined;
  try {
    const path = globalUpdateChildPath(canonicalRoot);
    const marker = readMarker(path);
    if (marker && (marker.phase === "pending" || marker.phase === "ambiguous")) {
      const start = marker.phase === "pending" ? marker.ownerStart : marker.custody?.ownerStart;
      const gated = process.platform === "linux" && (marker.phase === "pending" ? marker.gated === true : marker.custody !== undefined);
      const repair = !gated && (marker.phase === "ambiguous" ||
        process.platform === "linux" && !marker.intermediary && (marker.operation === "global install" || marker.operation === "global reconcile"))
        ? opts.repairAmbiguous : undefined;
      if ((gated && !sameProcessAlive(marker.owner, start)) || repair) {
        inspectGlobalUpdateChild(canonicalRoot);
        const before = readFileSync(path, "utf8");
        if (JSON.stringify(JSON.parse(before)) !== JSON.stringify(marker)) throw new Error("interrupted update marker changed before repair; nothing was cleared");
        if (sameProcessAlive(marker.owner, start)) throw new Error(`interrupted update owner is still running (pid ${marker.owner}); retry once it finishes`);
        repair?.();
        if (sameProcessAlive(marker.owner, start)) throw new Error("interrupted update owner became live during repair; nothing was cleared");
        if (marker.phase === "ambiguous" && marker.custody && (sameProcessAlive(marker.custody.pid, marker.custody.start) || processGroupAlive(marker.custody.pid)))
          throw new Error(`global update child has surviving processes (pid ${marker.custody.pid}); retry once they finish`);
        if (readFileSync(path, "utf8") !== before) throw new Error("interrupted update marker changed during repair; nothing was cleared");
        renameSync(path, `${path}.retained-${Date.now()}-${randomBytes(6).toString("hex")}`);
      }
    }
    assertNoProcessMutation(globalUpdateChildPath(canonicalRoot), "global cotal-ai update child", budget);
    if (opts.renew) {
      // Windows changes a file's times only through a handle that may write.
      const fd = openSync(lock, (process.platform === "win32" ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0));
      let timer: ReturnType<typeof setInterval> | undefined;
      stopRenewing = () => { clearInterval(timer); stopRenewing = undefined; closeSync(fd); };
      if (JSON.parse(readFileSync(fd, "utf8")).nonce !== held.nonce) throw new Error("global update reservation changed before renewal");
      timer = setInterval(() => {
        const now = new Date();
        try { futimesSync(fd, now, now); }
        catch { stopRenewing?.(); }
      }, 1_000).unref();
    }
    return () => { try { stopRenewing?.(); } finally { held.release(); } };
  } catch (e) {
    try { stopRenewing?.(); } finally { held.release(); }
    throw e;
  }
}

export interface ExtensionMutationOptions {
  readonly waitMs?: number;
  readonly borrowUpdateParent?: number;
  readonly label?: string;
  readonly timeoutMessage?: (pid: number) => string;
}

/** One lock acquisition the policy needs. The policy only says WHAT to acquire; the sync and async
 *  claimers differ only in HOW they acquire it (and, for async, how the wait is budgeted). */
interface LockRequest {
  readonly path: string;
  readonly opts: AcquireOptions;
}

type MutationPolicy = Generator<LockRequest, () => void, HeldLock>;

/** Update pass: acquire it, then refuse while an extension npm child is still marked live. */
function* updatePassPolicy(waitMs: number | undefined, writer = extensionMutationLockPath()): MutationPolicy {
  // The first lock can create the shared config root. A group-writable umask must not make
  // Cotal's own directory fail the completion writer's protected-ancestor check.
  mkdirSync(dirname(writer), { recursive: true, mode: 0o700 });
  const held = yield {
    path: `${writer}.update`,
    opts: {
      label: "a `cotal update` extension pass",
      waitMs: waitMs ?? 0,
      onTimeout: (owner) => new Error(`another extension update or mutation is in progress (pid ${owner.pid}) - retry once it finishes`),
    },
  };
  try {
    assertNoProcessMutation(`${writer}.npm-child`, EXTENSION_NPM);
    return () => held.release();
  } catch (e) {
    held.release();
    throw e;
  }
}

/** Shared pass -> writer order for every extension-prefix reader that can rewrite peer links and
 * every writer. An update child may borrow its live parent's pass, but always owns the writer. */
function* mutationPolicy(opts: ExtensionMutationOptions, writer = extensionMutationLockPath()): MutationPolicy {
  let releasePass: () => void;
  if (opts.borrowUpdateParent === undefined) {
    releasePass = yield* updatePassPolicy(opts.waitMs, writer);
  } else {
    const pass = inspectLock(`${writer}.update`);
    if (pass.state !== "active" || pass.owner.pid !== opts.borrowUpdateParent)
      throw new Error("the extension update parent no longer owns its pass lock");
    assertNoProcessMutation(`${writer}.npm-child`, EXTENSION_NPM);
    releasePass = () => {};
  }
  try {
    const held = yield {
      path: writer,
      opts: {
        label: opts.label ?? "an extension mutation",
        waitMs: opts.waitMs ?? 0,
        onTimeout: (owner) => new Error(
          opts.timeoutMessage?.(owner.pid) ?? `another extension mutation is in progress (pid ${owner.pid}) - retry once it finishes`,
        ),
      },
    };
    return () => {
      held.release();
      releasePass();
    };
  } catch (e) {
    releasePass();
    throw e;
  }
}

/** Drive a policy with the blocking acquirer. */
function runPolicy(policy: MutationPolicy): () => void {
  let step = policy.next();
  while (!step.done) {
    let held: HeldLock;
    try {
      held = acquireLock(step.value.path, step.value.opts);
    } catch (e) {
      policy.throw(e); // lets the policy release what it already holds; it rethrows
      throw e;
    }
    step = policy.next(held);
  }
  return step.value;
}

/** Drive a policy with the awaited acquirer. `waitMs` is one budget shared by every acquisition: each
 *  request waits at most what is left of it, so the pass and the writer together never exceed it. The
 *  budget counts only time spent waiting, so a computer that sleeps during the wait does not spend it. */
async function runPolicyAsync(policy: MutationPolicy, waitMs: number): Promise<() => void> {
  const budget = new WaitBudget(waitMs, LOCK_POLL_MS);
  let step = policy.next();
  while (!step.done) {
    let held: HeldLock;
    try {
      held = await acquireLockAsync(step.value.path, {
        ...step.value.opts,
        waitMs: Math.min(step.value.opts.waitMs ?? 0, Math.max(0, budget.remaining())),
        budget,
      });
    } catch (e) {
      policy.throw(e);
      throw e;
    }
    step = policy.next(held);
  }
  return step.value;
}

/** Blocking claim of the pass -> writer locks; see {@link mutationPolicy}. */
export function claimExtensionMutationLock(opts: ExtensionMutationOptions = {}, config?: string): () => void {
  const release = claimUpdateClosureAccess();
  try {
    const writer = runPolicy(mutationPolicy(opts, config === undefined ? undefined : join(config, ".extensions.lock")));
    return () => { try { writer(); } finally { release(); } };
  } catch (error) { release(); throw error; }
}

/** {@link claimExtensionMutationLock} for async callers: the wait is an awaited timer, not a blocked
 *  event loop, and `waitMs` is one budget of waiting time shared by the pass and the writer acquisition. A
 *  `localLaunch` claim passes another installation's proven abandoned update, as
 *  {@link claimUpdateClosureAccessAsync} decides; every other claim refuses it. */
export async function claimExtensionMutationLockAsync(opts: Omit<ExtensionMutationOptions, "borrowUpdateParent"> = {}, localLaunch = false): Promise<() => void> {
  const release = await claimUpdateClosureAccessAsync(localLaunch);
  try {
    const writer = await runPolicyAsync(mutationPolicy(opts), opts.waitMs ?? 0);
    return () => { try { writer(); } finally { release(); } };
  } catch (error) { release(); throw error; }
}

export function claimExtensionUpdatePass(opts: { waitMs?: number } = {}): () => void {
  const release = claimUpdateClosureAccess();
  try {
    const pass = runPolicy(updatePassPolicy(opts.waitMs));
    return () => { try { pass(); } finally { release(); } };
  } catch (error) { release(); throw error; }
}

export function extensionUpdatePassOwnedBy(pid: number): boolean {
  const found = inspectLock(extensionUpdatePassLockPath());
  return found.state === "active" && found.owner.pid === pid;
}

export type ProcessMutationRecord =
  | { readonly phase: "pending"; readonly owner: number; readonly ownerStart?: string; readonly intermediary: boolean; readonly nonce: string; readonly operation?: string; readonly gated?: true }
  | { readonly phase: "live"; readonly owner: number; readonly ownerStart?: string; readonly pid: number; readonly start?: string; readonly intermediary: boolean; readonly nonce: string; readonly operation?: string; readonly seedGroup?: true }
  | { readonly phase: "ambiguous"; readonly owner: number; readonly nonce: string; readonly operation?: string; readonly reason: string; readonly custody?: { readonly ownerStart: string; readonly pid: number; readonly start: string } };

export interface ProcessMutation {
  markLive(pid: number): void;
  markAmbiguous(reason: string): void;
  complete(status: number | null, signal: NodeJS.Signals | null, ambiguityReason: string): void;
  clear(): void;
}

export function processExitIsAmbiguous(
  status: number | null,
  signal: NodeJS.Signals | null,
  intermediary: boolean,
): boolean {
  return signal !== null || (intermediary && status !== 0);
}

export function beginExtensionNpmMutation(intermediary = process.platform === "win32", seedGroup = false): ProcessMutation {
  if (seedGroup && (process.platform !== "linux" || intermediary)) throw new Error("a seed npm process group requires direct Linux execution");
  return beginProcessMutation(extensionNpmMutationPath(), EXTENSION_NPM, intermediary, false, seedGroup);
}

export function beginGlobalUpdateChild(root: string, operation: "install" | "reconcile", gated = false): ProcessMutation {
  return beginProcessMutation(
    globalUpdateChildPath(root),
    `global ${operation}`,
    operation === "install" && process.platform === "win32",
    gated && process.platform === "linux",
  );
}

/** Local account records used only for the migration inspector's private-group proof. */
export interface UpdateCustodyAccounts {
  readonly passwd: string;
  readonly group: string;
  readonly nsswitch: string;
}

function boundedAccountFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    const limit = 1024 * 1024;
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0 || stat.size > limit) throw new Error(`untrusted local account file (${path})`);
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) { const count = readSync(fd, bytes, size, bytes.length - size, null); if (!count) break; size += count; }
    const after = fstatSync(fd);
    if (size > limit || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) throw new Error(`local account file changed or exceeded its limit (${path})`);
    return bytes.subarray(0, size).toString("utf8");
  } finally { closeSync(fd); }
}

/** Prove a primary group from complete local records. No NSS commands or ACL inspection. */
export function updateCustodyPrivateGroup(accounts: UpdateCustodyAccounts, uid: number, gid: number): boolean {
  if (Object.values(accounts).some(value => value.length > 1024 * 1024)) return false;
  const sources = new Map<string, string[]>();
  for (const raw of accounts.nsswitch.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const match = /^([\w-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) return false;
    if (!["passwd", "group"].includes(match[1]!)) continue;
    if (sources.has(match[1]!)) return false;
    sources.set(match[1]!, match[2]!.split(/\s+/).filter(Boolean));
  }
  if (["passwd", "group"].some(key => !sources.get(key)?.length || sources.get(key)!.some(source => !["files", "systemd"].includes(source)))) return false;
  const users: { name: string; uid: number; gid: number }[] = [];
  const ids = /^(0|[1-9]\d{0,9})$/;
  for (const line of accounts.passwd.split("\n").filter(Boolean)) {
    const row = line.split(":");
    if (row.length !== 7 || !row[0] || !ids.test(row[2]!) || !ids.test(row[3]!)) return false;
    users.push({ name: row[0], uid: Number(row[2]), gid: Number(row[3]) });
  }
  const self = users.filter(user => user.uid === uid);
  if (new Set(users.map(user => user.name)).size !== users.length || self.length !== 1 || self[0]!.gid !== gid || users.some(user => user.gid === gid && user.uid !== uid)) return false;
  const groups: { gid: number; members: string[] }[] = [];
  for (const line of accounts.group.split("\n").filter(Boolean)) {
    const row = line.split(":");
    if (row.length !== 4 || !row[0] || !ids.test(row[2]!)) return false;
    groups.push({ gid: Number(row[2]), members: row[3] ? row[3].split(",") : [] });
  }
  const primary = groups.filter(group => group.gid === gid);
  return primary.length === 1 && primary[0]!.members.every(member => member === self[0]!.name);
}

/** Read custody without acquiring, clearing, or repairing the parent's marker.
 * Group-writable paths require a locally proven primary private group. Extended ACLs are not examined. */
export function inspectGlobalUpdateChild(root: string, localAccounts?: UpdateCustodyAccounts): { owner: ReturnType<typeof inspectLock>; child: ProcessMutationRecord | undefined } {
  const canonical = realpathSync(root);
  let accounts = localAccounts;
  const protectedMode = (stat: Stats): boolean => {
    if ((stat.mode & 0o002) !== 0) return false;
    if ((stat.mode & 0o020) === 0) return true;
    if (!process.getuid || !process.getgid || stat.uid !== process.getuid() || stat.gid !== process.getgid()) return false;
    accounts ??= { passwd: boundedAccountFile("/etc/passwd"), group: boundedAccountFile("/etc/group"), nsswitch: boundedAccountFile("/etc/nsswitch.conf") };
    return updateCustodyPrivateGroup(accounts, process.getuid(), stat.gid);
  };
  for (let path = canonical;; path = dirname(path)) {
    const stat = lstatSync(path);
    const stickyRoot = path !== canonical && stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (!stat.isDirectory() || (!stickyRoot && !protectedMode(stat)) || (process.getuid && stat.uid !== 0 && stat.uid !== process.getuid()))
      throw new Error(`global update custody ancestor is not protected (${path})`);
    if (dirname(path) === path) break;
  }
  for (const path of [canonical, join(canonical, ".cotal-update.lock"), join(canonical, ".cotal-update-child")]) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (process.getuid && stat.uid !== process.getuid()) || !protectedMode(stat))
      throw new Error(`global update custody path is not protected (${path})`);
  }
  return { owner: inspectLock(join(canonical, ".cotal-update.lock")), child: readMarker(join(canonical, ".cotal-update-child")) };
}

/** Journal an actual mutating child across wrapper death. A gated child cannot mutate before
 * publication. A signalled gated child retains its exact identity and dedicated process group. */
function beginProcessMutation(path: string, operation: string, intermediary: boolean, gated = false, seedGroup = false): ProcessMutation {
  assertNoProcessMutation(path, operation);
  const nonce = randomBytes(12).toString("hex");
  const ownerStart = processStartToken(process.pid);
  if (gated && !ownerStart) throw new Error(`cannot identify the ${operation} owner`);
  writeMarker(path, { phase: "pending", owner: process.pid, ownerStart, intermediary, nonce, operation, ...(gated ? { gated: true } : {}) });
  return {
    markLive(pid) {
      if (!positiveInteger(pid)) throw new Error(`invalid ${operation} child pid ${pid}`);
      const current = readMarker(path);
      if (!current || current.nonce !== nonce)
        throw new Error(`${operation} marker changed before the child PID was published`);
      const start = processStartToken(pid);
      if (gated && !start) throw new Error(`cannot identify the ${operation} child`);
      // Older versions reject extra marker keys, even after the child exits.
      if (process.platform === "darwin") {
        const { darwinStartMs } = macStartEvidence(pid);
        if (darwinStartMs !== undefined) {
          try { writeSecretFileAtomic(`${path}.utc`, JSON.stringify({ nonce, pid, darwinStartMs })); }
          catch { /* Still publish the live PID. Without UTC, a running PID keeps the marker. */ }
        }
      }
      writeMarker(path, {
        phase: "live",
        owner: process.pid,
        ownerStart,
        pid,
        start,
        intermediary,
        nonce,
        operation,
        ...(seedGroup ? { seedGroup: true } : {}),
      });
    },
    markAmbiguous(reason) {
      const current = readMarker(path);
      if (!current || current.nonce !== nonce)
        throw new Error(`${operation} marker changed before ambiguity was recorded`);
      writeMarker(path, { phase: "ambiguous", owner: process.pid, nonce, operation, reason });
    },
    complete(status, signal, ambiguityReason) {
      if (seedGroup) {
        const current = readMarker(path);
        if (current?.phase !== "live" || current.nonce !== nonce) throw new Error(`${operation} marker changed before completion`);
        if (seedProcessGroupAlive(current.pid)) throw new Error(`${operation} has a running process group (${current.pid}). Retry once it exits.`);
        removeMarker(path, nonce);
        return;
      }
      if (processExitIsAmbiguous(status, signal, intermediary)) {
        const current = readMarker(path);
        if (!current || current.nonce !== nonce)
          throw new Error(`${operation} marker changed before ambiguity was recorded`);
        const custody = gated && current.phase === "live" && ownerStart && current.start
          ? { ownerStart, pid: current.pid, start: current.start } : undefined;
        writeMarker(path, { phase: "ambiguous", owner: process.pid, nonce, operation, reason: ambiguityReason, custody });
        return;
      }
      removeMarker(path, nonce);
    },
    clear() {
      removeMarker(path, nonce);
    },
  };
}

/** Refuse while a marked npm child is live. With a `budget`, wait for it first, in pauses charged to the
 *  budget, so a computer that sleeps during the wait does not spend it. */
function assertNoProcessMutation(path: string, operation: string, budget?: WaitBudget): void {
  if (process.platform === "win32" && clearWindowsNpmRun(path, operation, budget)) return;
  let marker = readMarker(path);
  const childAlive = (live: Extract<ProcessMutationRecord, { phase: "live" }>): boolean =>
    live.seedGroup ? process.platform !== "linux" || seedProcessGroupAlive(live.pid) :
    sameProcessAlive(live.pid, live.start, childStartMs(path, live)) || (process.platform === "linux" &&
      (live.operation === "global install" || live.operation === "global reconcile") && processGroupAlive(live.pid));
  while (marker?.phase === "live" && childAlive(marker) && budget && budget.remaining() > 0) {
    const pause = Math.min(100, budget.remaining());
    const started = Date.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
    budget.charge(pause, started, Date.now());
    marker = readMarker(path);
  }
  if (!marker) return;
  if (marker.phase === "ambiguous") {
    if (marker.custody) throw new Error(`${marker.operation ?? operation} ended ambiguously (${marker.reason}; ${path}). Run \`cotal update --self\` after its processes exit`);
    throw new Error(`${marker.operation ?? operation} ended ambiguously (${marker.reason}; ${path}) - if no descendant process is running, remove the marker and retry`);
  }
  if (marker.phase === "pending") {
    if (sameProcessAlive(marker.owner, marker.ownerStart))
      throw new Error(`${marker.operation ?? operation} is starting under pid ${marker.owner} - retry once it finishes`);
    if (marker.gated) throw new Error(`${marker.operation ?? operation} stopped before publishing its child PID (${path}). Run \`cotal update --self\` to recover it`);
    throw new Error(`${marker.operation ?? operation} may have been orphaned before publishing its child PID (${path}) - if no descendant process is running, remove the marker and retry`);
  }
  if (childAlive(marker)) {
    if (marker.seedGroup) throw new Error(`${marker.operation ?? operation} has a running process group (${marker.pid}). Retry once it exits.`);
    throw new Error(`${marker.operation ?? operation} is still running (pid ${marker.pid}) - retry once it finishes`);
  }
  if (marker.intermediary) {
    const ownerAlive = sameProcessAlive(marker.owner, marker.ownerStart);
    throw new Error(
      ownerAlive
        ? `${marker.operation ?? operation} intermediary exited while its wrapper is still classifying descendant state - retry once it finishes`
        : `${marker.operation ?? operation} intermediary exited after its wrapper died; descendant completion is unproved (${path}) - if no descendant process is running, remove the marker and retry`,
    );
  }
  removeMarker(path, marker.nonce);
}

/** What is written only after an npm run has ended, when what it left could not be counted. npm keeps its output open until it ends itself. In a self-update
 *  it runs in a job of a worker, and Windows ends everything in that job with the worker. */
const WINDOWS_NPM_ENDED = {
  [EXTENSION_NPM]: /^Windows npm intermediary exited \d+; descendant completion is unproved$/,
  [GLOBAL_INSTALL]: /^Windows npm job completion could not be verified$/,
};

/** Remove the record of an npm run on Windows that is over. One that goes on is waited for within `budget`, then refused. False: this record does not say. */
function clearWindowsNpmRun(path: string, claim: string, budget?: WaitBudget): boolean {
  for (;;) {
    const marker = readMarker(path);
    if (!marker) return true;
    const operation = claim === EXTENSION_NPM ? EXTENSION_NPM : marker.operation === GLOBAL_INSTALL ? GLOBAL_INSTALL : undefined;
    if (!operation || marker.phase === "ambiguous" && !WINDOWS_NPM_ENDED[operation].test(marker.reason)) return false;
    if (marker.phase !== "ambiguous") {
      const written = lstatSync(path, { throwIfNoEntry: false })?.mtimeMs;
      if (written === undefined) return true;
      if (windowsNpmRuns(marker, written)) {
        if (!budget || budget.remaining() <= 0)
          throw new Error(`${operation} is still running (pid ${marker.phase === "live" ? marker.pid : marker.owner}) - retry once it finishes`);
        const pause = Math.min(1_000, budget.remaining());
        const started = Date.now();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
        budget.charge(pause, started, Date.now());
        continue;
      }
      // Its owner has ended too, so nobody changes this record any more. What the owner wrote last counts.
      if (JSON.stringify(readMarker(path)) !== JSON.stringify(marker)) continue;
    }
    removeMarker(path, marker.nonce);
    return true;
  }
}

/** The programs that an npm run on Windows consists of. */
const NPM_PROGRAM = /^(?:cmd|npm|node|cotal-node)\.exe$/i;
/** How far the clock may be off between the birth of a process and the record that is written right after it. */
const RECORD_LAG_MS = 5_000;
/** Windows counts from 1601 in steps of 100 nanoseconds, the time of a file here from 1970 in milliseconds. */
const birthMs = (token: string): number => Number(BigInt(token) / 10_000n) - 11_644_473_600_000;

/** Whether the npm run of this record still goes on: the process that began it, the one that it started, or a child of that one, which keeps the number
 *  of its parent when that has ended. Windows gives a number away again, and no record there holds a start time. So the time at which the record was
 *  written decides: what has a recorded number was born before it, and a child was not. That is the time of its file, which only Cotal writes. A field
 *  for it would make an older Cotal refuse the record. */
function windowsNpmRuns(marker: Extract<ProcessMutationRecord, { phase: "pending" | "live" }>, written: number): boolean {
  const first = marker.phase === "live" ? marker.pid : marker.owner;
  const recorded = (pid: number): boolean => pid === marker.owner || pid === first;
  const listed = windowsProcesses().filter(({ pid, parent, name }) => recorded(pid) || parent === first && NPM_PROGRAM.test(name));
  const births = readWindowsBinding((binding, pids: number[]) => pids.map((pid) => binding.creationToken(pid) ?? null), listed.map(({ pid }) => pid));
  // The list still has a process for a moment after it has ended. One that runs and has no birth is one that Windows doesn't let this process look
  // at. Its name decides then: a program of another account that only got the number seldom has one of npm's.
  const rows = listed.flatMap(({ pid, name }, at) => { const token = births[at]; return sameProcessAlive(pid, undefined) ? [{ pid, name, born: token ? birthMs(token) : undefined }] : []; });
  if (rows.some(({ name, born }) => born === undefined && NPM_PROGRAM.test(name))) return true;
  // Another program can have the number that npm was started with. The children born after that one are its own.
  const reused = rows.find(({ pid }) => pid === first)?.born ?? Infinity;
  return rows.some(({ pid, born }) => born !== undefined && (recorded(pid) ? born <= written + RECORD_LAG_MS : born >= written - RECORD_LAG_MS && born < reused));
}

/** An old installer may have replaced the marker without knowing about the UTC record. */
function childStartMs(path: string, marker: Extract<ProcessMutationRecord, { phase: "live" }>): number | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    const bytes = readLocalRecordSource(`${path}.utc`, 512, true);
    if (!bytes) return undefined;
    const saved = JSON.parse(bytes.toString("utf8"));
    return saved?.nonce === marker.nonce && saved.pid === marker.pid ? saved.darwinStartMs : undefined;
  } catch { return undefined; }
}

function sameProcessAlive(pid: number, start: string | undefined, darwinStartMs?: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
  }
  return processStartMatches(pid, start, darwinStartMs) !== false;
}

function processGroupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

/** A zombie cannot write. Recheck newly visible PIDs without requiring unrelated processes to stay put. */
function seedProcessGroupAlive(pgid: number): boolean {
  if (!processGroupAlive(pgid)) return false;
  const inspected = new Set<string>();
  const memberAlive = (entry: string): boolean => {
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 3);
      return Number(group) === pgid && state !== "Z" && state !== "X";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return false;
      throw error;
    }
  };
  for (let pass = 0; pass < 4; pass++) {
    const unseen = readdirSync("/proc").filter(entry => /^\d+$/.test(entry) && !inspected.has(entry));
    if (!unseen.length) return false;
    for (const entry of unseen) {
      if (memberAlive(entry)) return true;
      inspected.add(entry);
    }
  }
  return processGroupAlive(pgid);
}

function readMarker(path: string): ProcessMutationRecord | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`process mutation marker is unreadable (${path}): ${(e as Error).message}`);
  }
  if (!validMarker(parsed))
    throw new Error(`process mutation marker is invalid (${path}) - inspect running npm/cotal processes before removing it`);
  return parsed;
}

function validMarker(value: unknown): value is ProcessMutationRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const marker = value as Record<string, unknown>;
  if (!positiveInteger(marker.owner) || !validNonce(marker.nonce) || !optionalString(marker.operation)) return false;
  if (marker.phase === "pending") {
    return optionalString(marker.ownerStart) && typeof marker.intermediary === "boolean" &&
      (marker.gated === undefined || marker.gated === true && typeof marker.ownerStart === "string" && !marker.intermediary && (marker.operation === "global install" || marker.operation === "global reconcile")) &&
      exactKeys(marker, ["phase", "owner", "ownerStart", "intermediary", "nonce", "operation", "gated"]);
  }
  if (marker.phase === "live") {
    return positiveInteger(marker.pid) && optionalString(marker.ownerStart) && optionalString(marker.start) &&
      typeof marker.intermediary === "boolean" &&
      (marker.seedGroup === undefined || marker.seedGroup === true && marker.intermediary === false && marker.operation === EXTENSION_NPM) &&
      exactKeys(marker, ["phase", "owner", "ownerStart", "pid", "start", "intermediary", "nonce", "operation", "seedGroup"]);
  }
  if (marker.phase === "ambiguous") {
    const custody = marker.custody as Record<string, unknown> | undefined;
    return typeof marker.reason === "string" && marker.reason.length > 0 &&
      (custody === undefined || Boolean(custody && typeof custody === "object" && !Array.isArray(custody) &&
        (marker.operation === "global install" || marker.operation === "global reconcile") && positiveInteger(custody.pid) &&
        typeof custody.ownerStart === "string" && custody.ownerStart.length > 0 && typeof custody.start === "string" && custody.start.length > 0 &&
        exactKeys(custody, ["ownerStart", "pid", "start"]))) &&
      exactKeys(marker, ["phase", "owner", "nonce", "operation", "reason", "custody"]);
  }
  return false;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length > 0);
}

function validNonce(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{24}$/.test(value);
}

function exactKeys(record: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function writeMarker(path: string, marker: ProcessMutationRecord): void {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(marker)}\n`, { flag: "wx", mode: 0o600 });
  renameSync(tmp, path);
}

function removeMarker(path: string, nonce: string): void {
  const marker = readMarker(path);
  if (marker?.nonce !== nonce) return;
  if (process.platform === "darwin") {
    try { rmSync(`${path}.utc`, { force: true }); } catch { /* A later marker has a different nonce. */ }
  }
  rmSync(path, { force: true });
}
