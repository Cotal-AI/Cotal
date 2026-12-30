/**
 * Startup update-recovery detection and post-start systemd recovery verification.
 *
 * When an interrupted update leaves a restorable `update-recovery.json` record and a native
 * `daemon serve` starts on Linux, `serve()` runs `recoverInterruptedUpdate(..., true)` before
 * opening `daemon.sock` or calling `systemd-notify --ready`. That recovery restores the previous
 * release onto disk, spawns a bound `cotal update` reconcile child from that restored release,
 * then throws so the native supervisor restarts the restored binary.
 *
 * Two rules keep that recovery deadlock-free across both older published releases and current
 * builds without weakening ordinary update or service-start guarantees:
 *
 *  1. On Linux, when native `daemon serve` (`COTAL_DAEMON_NATIVE_SERVICE === "1"`) spawns the
 *     restored reconcile child before opening `daemon.sock`, it acquires
 *     `<state>/service-startup-recovery.lock`, verifies `service-repair.lock` under a brief take,
 *     and parks `<state>/service-unit.json` at `<state>/service-startup-recovery.json` for the span
 *     of that reconcile child, restoring it immediately when the child exits (and automatically if a
 *     later command inspects the daemon state after an interrupted recovery). Every published and
 *     current reconcile child keeps its unchanged environment and sees `service-repair.lock` free
 *     during `preflightInstalledDaemon`: `reportRunningManager` verifies continuity normally through
 *     `daemonPaths()`, while `waitForInstalledDaemonGeneration` sees no `service-unit.json` and
 *     returns immediately without starting its own unit or waiting 120s on itself. Foreground
 *     `cotal daemon serve`, `cotal update` children, and macOS and Windows keep the receipt and the
 *     wait.
 *
 *  2. `systemctl --user start` for an installed daemon waits through verified startup progress.
 *     Its initial silence window is the unit's `TimeoutStartSec=60` plus a 5-second margin. When start fails
 *     only because startup recovery intentionally exited after restoring the previous CLI, the
 *     caller waits up to `TimeoutStartSec` for `Restart=always` to bring up the restored daemon at
 *     that exact `previous` version, gated on before/after proof on `<home>/update-recovery.json`.
 */
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  acquireLock,
  acquireLockAsync,
  boundedUpdateReason,
  claimUpdateClosureAccess,
  CommandFailure,
  homeCotalDir,
  inspectLock,
  processStartToken,
  readLocalRecordSource,
  readUpdateRecovery,
  recoveryDisposition,
  recoveryOwner,
  recoveryProcessStartToken,
  WaitBudget,
  type AcquireOptions,
  type HeldLock,
  type UpdateRecovery,
} from "@cotal-ai/workspace";
import { queryDaemon } from "./client.js";
import { checkDir, DAEMON_PROTOCOL_VERSION, daemonUserServiceEnv, EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { nativeRun } from "./install-native-run.js";
import { readReceipt, unitReceiptFile } from "./install-receipt.js";
import { brokenServiceNode } from "./install-service-node.js";
import type { NativeRun } from "./install.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";
import { observeSystemdStart } from "./systemd-start-observer.js";
import { workerStartupSilenceMs } from "./systemd-notify.js";
import { toldStartFailure } from "./worker-startup-report.js";

/** `TimeoutStartSec` in the rendered systemd user unit, and the post-recovery readiness bound. */
export const DAEMON_SYSTEMD_START_TIMEOUT_SEC = 60;
/** Margin above `TimeoutStartSec` so `systemctl --user start` returns its own exit status rather than `ETIMEDOUT`. */
export const DAEMON_SYSTEMD_START_CALL_MARGIN_SEC = 5;
/** Initial observation window before any Linux startup progress is visible. */
export const DAEMON_SYSTEMD_START_TIMEOUT_MS =
  (DAEMON_SYSTEMD_START_TIMEOUT_SEC + DAEMON_SYSTEMD_START_CALL_MARGIN_SEC) * 1000;
/** Maximum wait for `Restart=always` to bring up the restored daemon after proven startup recovery. */
export const DAEMON_SYSTEMD_RECOVERY_WAIT_MS = DAEMON_SYSTEMD_START_TIMEOUT_SEC * 1000;

export interface DaemonClosureScope {
  suspend<T>(fn: () => Promise<T>, remainingBudgetMs?: () => number): Promise<T>;
  release(): void;
}

export interface DaemonClosureScopeDeps {
  readonly claim?: (recover?: boolean) => () => void;
  readonly acquire?: (path: string, opts?: AcquireOptions) => Promise<HeldLock>;
  readonly inspect?: typeof inspectLock;
  readonly readRecovery?: typeof readUpdateRecovery;
  readonly lockFile?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultReacquireWaitMs?: number;
}

/** The daemon's installation-lock and recovery-receipt polls, and the grace of their wait budgets. */
const CLOSURE_PAUSE_MS = 25;

async function acquireBoundedDaemonClosure(
  waitMs: number,
  env: NodeJS.ProcessEnv,
  acquire: (path: string, opts?: AcquireOptions) => Promise<HeldLock>,
  inspect: typeof inspectLock,
  readRecovery: typeof readUpdateRecovery,
  lockFile: string,
): Promise<() => void> {
  const boundedWaitMs = Math.max(0, waitMs);
  // Each bound counts only the time this wait spent pausing, so a computer that sleeps during the wait
  // does not spend it.
  const overall = new WaitBudget(boundedWaitMs, CLOSURE_PAUSE_MS);
  let update: WaitBudget | undefined;
  let announced = false;
  let announcedWriter = false;
  const pause = async (ms: number): Promise<void> => {
    const started = Date.now();
    await delay(ms);
    const ended = Date.now();
    for (const budget of [overall, update]) budget?.charge(ms, started, ended);
  };

  for (;;) {
    const current = inspect(lockFile);
    const record = readRecovery();
    if (current.state !== "active") {
      if (record && record.phase !== "verified-ready") {
        throw new Error("an interrupted update needs restoration; run `cotal update --self`");
      }
      let held: HeldLock | undefined;
      try {
        held = await acquire(lockFile, { label: "a closure writer", waitMs: 0 });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes("is held by a live process")) throw error;
      }
      if (held) {
        const afterRecord = readRecovery();
        if (afterRecord && afterRecord.phase !== "verified-ready") {
          held.release();
          throw new Error("an interrupted update needs restoration; run `cotal update --self`");
        }
        const startToken = processStartToken(process.pid) ?? "";
        env.COTAL_UPDATE_CLOSURE_OWNER = String(process.pid);
        env.COTAL_UPDATE_CLOSURE_NONCE = held.nonce;
        env.COTAL_UPDATE_CLOSURE_START = startToken;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          held.release();
          if (env.COTAL_UPDATE_CLOSURE_NONCE === held.nonce) {
            delete env.COTAL_UPDATE_CLOSURE_OWNER;
            delete env.COTAL_UPDATE_CLOSURE_NONCE;
            delete env.COTAL_UPDATE_CLOSURE_START;
            delete env.COTAL_UPDATE_CLOSURE_TRANSACTION;
          }
        };
      }
      const raced = inspect(lockFile);
      if (raced.state !== "active") {
        await pause(Math.min(10, Math.max(1, overall.remaining())));
        if (overall.remaining() <= 0) {
          throw new Error(`the Cotal update closure lock did not settle within ${Math.round(boundedWaitMs / 1000)} seconds`);
        }
        continue;
      }
    }
    const active = current.state === "active" ? current : inspect(lockFile);
    if (active.state !== "active") continue;
    if (
      String(active.owner.pid) === env.COTAL_UPDATE_CLOSURE_OWNER &&
      active.owner.nonce === env.COTAL_UPDATE_CLOSURE_NONCE
    ) {
      return () => {};
    }
    const latestRecord = readRecovery();
    const updating = latestRecord?.owner?.pid === active.owner.pid && latestRecord.owner.nonce === active.owner.nonce;
    if (updating) {
      update ??= new WaitBudget(Math.min(120_000, Math.max(0, overall.remaining())), CLOSURE_PAUSE_MS);
      if (!announced) {
        console.error("waiting for a Cotal update to finish");
        announced = true;
      }
    } else if (!announcedWriter && overall.waited() >= 1_000) {
      console.error(`waiting for another cotal command (pid ${active.owner.pid}) to finish changing this installation`);
      announcedWriter = true;
    }
    const effectiveWaitMs = updating ? Math.min(120_000, boundedWaitMs) : boundedWaitMs;
    const bound = updating ? update! : overall;
    if (bound.remaining() <= 0) {
      throw new Error(
        updating
          ? `Cotal update did not finish within ${Math.round(effectiveWaitMs / 1000)} seconds; retry once it finishes`
          : `closure writer pid ${active.owner.pid} did not finish within ${Math.round(boundedWaitMs / 1000)} seconds`,
      );
    }
    await pause(Math.min(CLOSURE_PAUSE_MS, Math.max(1, bound.remaining())));
  }
}

/**
 * Claim `.update-closure.lock` for a `bin/daemon/` caller (`setup.ts`) so `startSystemdDaemonUnit`
 * can suspend that single claim during proven startup recovery without exposing a public workspace
 * symbol or risking a double-release if re-acquisition fails. Re-acquisition announces contended
 * waits on stderr like `main`, preserves the interrupted-update restoration check, and stays
 * bounded by the remaining recovery budget with no 300-second synchronous fallback.
 */
let activeDaemonClosureScope: DaemonClosureScope | undefined;

export function claimSuspendableDaemonClosure(deps: DaemonClosureScopeDeps = {}): DaemonClosureScope {
  const claim = deps.claim ?? claimUpdateClosureAccess;
  const acquire = deps.acquire ?? acquireLockAsync;
  const inspect = deps.inspect ?? inspectLock;
  const readRecovery = deps.readRecovery ?? readUpdateRecovery;
  const env = deps.env ?? process.env;
  const fallbackWaitMs = deps.defaultReacquireWaitMs ?? DAEMON_SYSTEMD_RECOVERY_WAIT_MS;
  let releaseUnderlying: (() => void) | undefined = claim();
  const previousScope = activeDaemonClosureScope;
  const scope: DaemonClosureScope = {
    async suspend<T>(fn: () => Promise<T>, remainingBudgetMs?: () => number): Promise<T> {
      if (!releaseUnderlying || env.COTAL_UPDATE_CLOSURE_TRANSACTION === "1") return await fn();
      const drop = releaseUnderlying;
      releaseUnderlying = undefined;
      drop();
      let failed = false;
      try {
        return await fn();
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        const waitMs = Math.max(0, remainingBudgetMs ? remainingBudgetMs() : fallbackWaitMs);
        try {
          const lockFile = deps.lockFile ?? join(homeCotalDir(), ".update-closure.lock");
          releaseUnderlying = await acquireBoundedDaemonClosure(
            waitMs,
            env,
            acquire,
            inspect,
            readRecovery,
            lockFile,
          );
        } catch (reacquireError) {
          if (!failed) {
            const detail = reacquireError instanceof Error ? reacquireError.message : String(reacquireError);
            throw new CommandFailure(
              "refused",
              "DEPENDENCY_UNAVAILABLE",
              `could not reacquire the Cotal update closure lock after native daemon recovery (${detail})`,
              { remedy: "wait for any active Cotal update to finish, inspect `cotal daemon status`, and run the command again" },
            );
          }
        }
      }
    },
    release(): void {
      if (activeDaemonClosureScope === scope) activeDaemonClosureScope = previousScope;
      const drop = releaseUnderlying;
      releaseUnderlying = undefined;
      drop?.();
    },
  };
  activeDaemonClosureScope = scope;
  return scope;
}

export interface SuspendServiceLockDeps {
  readonly acquire?: (path: string, opts?: AcquireOptions) => Promise<HeldLock>;
  readonly defaultReacquireWaitMs?: number;
  readonly onWait?: () => void;
}

export const SERVICE_LOCK_WAIT_LINE = "waiting for another daemon service operation to finish";

function announceServiceLockWait(): void { console.error(SERVICE_LOCK_WAIT_LINE); }

/**
 * Acquire `service-repair.lock` with a `suspend` helper that releases the lock around a proven
 * recovery wait, announces contended re-acquires, bounds re-acquisition to the remaining recovery
 * budget, and converts any re-acquisition timeout into a clean `CommandFailure` refusal.
 */
export async function claimSuspendableServiceRepairLock(
  lockPath: string,
  enabled = ["darwin", "linux", "win32"].includes(process.platform),
  deps: SuspendServiceLockDeps = {},
): Promise<{ suspend<T>(fn: () => Promise<T>, remainingBudgetMs?: () => number): Promise<T>; release(): void }> {
  const acquire = deps.acquire ?? acquireLockAsync;
  const fallbackWaitMs = deps.defaultReacquireWaitMs ?? DAEMON_SYSTEMD_RECOVERY_WAIT_MS;
  const onWait = deps.onWait ?? announceServiceLockWait;
  let lock: HeldLock | undefined = enabled ? await acquire(lockPath) : undefined;
  return {
    async suspend<T>(fn: () => Promise<T>, remainingBudgetMs?: () => number): Promise<T> {
      if (!lock) return await fn();
      const drop = lock;
      lock = undefined;
      drop.release();
      let failed = false;
      try {
        return await fn();
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        const waitMs = Math.max(0, remainingBudgetMs ? remainingBudgetMs() : fallbackWaitMs);
        try {
          lock = await acquire(lockPath, {
            label: "the daemon service lock",
            waitMs,
            onWait,
          });
        } catch (reacquireError) {
          if (!failed) {
            const detail = reacquireError instanceof Error ? reacquireError.message : String(reacquireError);
            throw new CommandFailure(
              "refused",
              "DEPENDENCY_UNAVAILABLE",
              `could not reacquire the daemon service lock after native daemon recovery (${detail})`,
              { remedy: "inspect `cotal daemon status` and retry once the other daemon service operation finishes" },
            );
          }
        }
      }
    },
    release(): void {
      const drop = lock;
      lock = undefined;
      drop?.release();
    },
  };
}

/** Lock held by native Linux startup recovery while `service-unit.json` is parked. */
export function startupRecoveryReceiptLockFile(paths: Pick<DaemonPaths, "state">): string {
  return join(paths.state, "service-startup-recovery.lock");
}

/** Where native Linux startup recovery parks `service-unit.json` while its reconcile child runs. */
export function startupRecoveryParkedReceiptFile(paths: Pick<DaemonPaths, "state">): string {
  return join(paths.state, "service-startup-recovery.json");
}

const defaultDaemonState = () => ({ state: join(homeCotalDir(), "daemon") });
/** The native rollback intent: present from before a startup rollback parks the receipt until it is finished. */
export const rollbackIntentFile = ({ state }: Pick<DaemonPaths, "state">) => join(state, "service-startup-rollback.json");

function readRollbackIntent(paths: Pick<DaemonPaths, "state">): Pick<UpdateRecovery, "previous" | "target" | "reason"> | undefined {
  const raw = readLocalRecordSource(rollbackIntentFile(paths), 64 * 1024, true);
  if (!raw) return;
  const intent = JSON.parse(raw.toString("utf8"));
  if (intent?.v === 1 && [intent.previous, intent.target, intent.reason].every(field => typeof field === "string")) return intent;
}

/** A matching interrupted startup rollback already owns its receipt's recovery. */
export function hasParkedNativeStartupRollback(version?: string): boolean {
  if (process.platform !== "linux") return false;
  const paths = defaultDaemonState();
  if (!existsSync(startupRecoveryParkedReceiptFile(paths)) || existsSync(unitReceiptFile(paths))) return false;
  try {
    const recovery = readUpdateRecovery();
    const intent = readRollbackIntent(paths);
    return !!intent && !!recovery && intent.previous === recovery.previous && intent.target === recovery.target &&
      (version === undefined || version === intent.previous && recovery.installed === version && recovery.phase === "verified-ready");
  } catch { return false; }
}

function syncStateDirectory(state: string): void {
  const fd = openSync(state, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Record an interrupted native rollback before the updater can publish the previous entry. */
export function recordNativeStartupRollback(daemonHome: string | undefined): boolean {
  if (process.platform !== "linux" || process.env.COTAL_DAEMON_NATIVE_SERVICE !== "1" || daemonHome !== undefined) return false;
  const paths = defaultDaemonState();
  if (!existsSync(unitReceiptFile(paths)) && !existsSync(startupRecoveryParkedReceiptFile(paths))) return false;
  const recovery = readUpdateRecovery();
  if (recovery?.phase !== "restoring") return false;
  const record = rollbackIntentFile(paths);
  const temp = `${record}.${randomUUID()}`;
  try {
    checkDir(paths.state, process.getuid!());
    const { previous, target } = recovery;
    const reason = boundedUpdateReason(recovery.reason);
    writeFileSync(temp, `${JSON.stringify({ v: 1, previous, target, reason })}\n`, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temp, record);
    syncStateDirectory(paths.state);
    return true;
  } catch {
    // Do not withhold the known-good CLI if the service receipt cannot be safely parked.
    return false;
  } finally {
    try { rmSync(temp, { force: true }); } catch { /* The temporary name is not a recovery record. */ }
  }
}

/** Finalize the service receipt after reconciliation, without restarting a daemon or changing its saved preferences. */
export function finishNativeStartupRollback(): boolean | undefined {
  if (process.platform !== "linux") return;
  const paths = defaultDaemonState();
  const record = rollbackIntentFile(paths);
  if (!existsSync(record)) return;
  try {
    checkDir(paths.state, process.getuid!());
    if (readUpdateRecovery()) return;
    const lock = acquireLock(startupRecoveryReceiptLockFile(paths), { waitMs: 0 });
    try {
      if (readUpdateRecovery()) return;
      if (!readRollbackIntent(paths)) return;
      const repair = acquireLock(join(paths.state, "service-repair.lock"), { waitMs: 0 });
      try {
        const wasParked = existsSync(startupRecoveryParkedReceiptFile(paths));
        restoreParkedStartupReceiptUnlocked(paths);
        if (existsSync(startupRecoveryParkedReceiptFile(paths))) return;
        syncStateDirectory(paths.state);
        rmSync(record);
        syncStateDirectory(paths.state);
        return wasParked;
      } finally { repair.release(); }
    } finally { lock.release(); }
  } catch { /* Leave the intent for a later start or update, without refusing either. */ }
}

/** Give an in-progress native recovery time to put its receipt back before update preflight. */
export async function withStartupReceiptForUpdate(paths: Pick<DaemonPaths, "state">, check: () => boolean): Promise<boolean> {
  if (process.platform !== "linux" || process.env.COTAL_UPDATE_PARENT === String(process.ppid)) return check();
  const parkLock = startupRecoveryReceiptLockFile(paths);
  const parkedByRecovery = () => (existsSync(startupRecoveryParkedReceiptFile(paths)) || existsSync(rollbackIntentFile(paths))) && inspectLock(parkLock).state === "active";
  // The wait counts only the time it spent pausing, so a computer that sleeps during it does not spend it.
  const budget = new WaitBudget(DAEMON_SYSTEMD_RECOVERY_WAIT_MS, CLOSURE_PAUSE_MS);
  let announced = false;
  for (;;) {
    if (!parkedByRecovery()) {
      try { return check(); }
      catch (error) { if (!parkedByRecovery()) throw error; }
    }
    if (!announced) { announceServiceLockWait(); announced = true; }
    // A receipt whose recovery is still live is not permission to control the native service.
    if (budget.remaining() <= 0) return false;
    const ms = Math.min(CLOSURE_PAUSE_MS, Math.max(1, budget.remaining()));
    const started = Date.now();
    await delay(ms);
    budget.charge(ms, started, Date.now());
  }
}

function validReceiptBuffer(raw: Buffer | undefined): boolean {
  if (!raw) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(raw.toString("utf8")); }
  catch { return false; }
  if (!parsed || typeof parsed !== "object") return false;
  const row = parsed as Record<string, unknown>;
  if (
    row.v !== 1 ||
    typeof row.unit !== "string" ||
    typeof row.unitPath !== "string" ||
    typeof row.unitSha256 !== "string" ||
    typeof row.installedAt !== "string"
  ) {
    return false;
  }
  return row.mechanism === undefined || row.mechanism === "systemd-user" || row.mechanism === "launchd-agent" || row.mechanism === "scheduled-task";
}

function restoreParkedStartupReceiptUnlocked(paths: Pick<DaemonPaths, "state">, restore = true): void {
  const parked = startupRecoveryParkedReceiptFile(paths);
  try {
    if (!lstatSync(parked, { throwIfNoEntry: false })) return;
  } catch {
    return;
  }
  const receipt = unitReceiptFile(paths);
  if (existsSync(receipt)) {
    const raw = readLocalRecordSource(parked, 64 * 1024, true);
    if (validReceiptBuffer(raw)) rmSync(parked, { force: true });
    return;
  }
  const raw = readLocalRecordSource(parked, 64 * 1024, true);
  if (!validReceiptBuffer(raw)) {
    throw new CommandFailure("refused", "CONFLICT", "the parked daemon service receipt could not be verified; nothing was changed");
  }
  if (restore) renameSync(parked, receipt);
}

/**
 * Restore `<state>/service-unit.json` from `<state>/service-startup-recovery.json` if an earlier
 * native Linux startup recovery died while its reconcile child was running, refusing if a live
 * native startup recovery still holds `service-startup-recovery.lock`.
 */
export function restoreParkedStartupReceipt(paths: Pick<DaemonPaths, "state">, allowLiveStartupRecovery = false): void {
  if (process.platform !== "linux") return;
  try {
    if (!lstatSync(startupRecoveryParkedReceiptFile(paths), { throwIfNoEntry: false })) return;
  } catch {
    return;
  }
  const held = inspectLock(startupRecoveryReceiptLockFile(paths));
  if (allowLiveStartupRecovery && hasParkedNativeStartupRollback()) return;
  if (held.state === "active" && held.owner.pid !== process.pid) {
    if (allowLiveStartupRecovery) return;
    throw new CommandFailure("refused", "CONFLICT", "the daemon service is recovering an interrupted update; retry once startup recovery finishes");
  }
  restoreParkedStartupReceiptUnlocked(paths);
}

/**
 * Run the startup recovery `reconcile` child for native Linux `daemon serve` with
 * `<state>/service-unit.json` parked under `service-startup-recovery.lock` (releasing
 * `service-repair.lock` before spawning so the child's `preflightInstalledDaemon` check passes),
 * without changing the child's environment. Every published and current reconcile child keeps
 * `daemonPaths()` intact for `reportRunningManager` (`preparedRestart: true` and deferred-admission
 * alike) and returns immediately from `waitForInstalledDaemonGeneration` because `service-unit.json`
 * is absent.
 */
export async function withNativeStartupRecoveryReconcile<T>(
  run: () => Promise<T>,
  opts: {
    readonly stateDir?: string;
    readonly daemonHome?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly acquire?: (path: string, opts?: AcquireOptions) => Promise<HeldLock>;
  } = {},
): Promise<T> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform !== "linux" || env.COTAL_DAEMON_NATIVE_SERVICE !== "1" || opts.daemonHome !== undefined) {
    return await run();
  }
  const state = opts.stateDir ?? join(homeCotalDir(), "daemon");
  const receipt = unitReceiptFile({ state });
  const parked = startupRecoveryParkedReceiptFile({ state });
  if (!existsSync(receipt) && !existsSync(parked)) return await run();
  const acquire = opts.acquire ?? acquireLockAsync;
  const parkLock = await acquire(startupRecoveryReceiptLockFile({ state }), {
    label: "the daemon startup recovery lock",
    waitMs: DAEMON_SYSTEMD_RECOVERY_WAIT_MS,
    onWait: announceServiceLockWait,
  });
  let moved = false;
  try {
    const repairLock = await acquire(join(state, "service-repair.lock"), {
      label: "the daemon service lock",
      waitMs: 5_000,
      onWait: announceServiceLockWait,
    });
    try {
      if (!existsSync(receipt)) {
        restoreParkedStartupReceiptUnlocked({ state }, false);
        moved = existsSync(parked);
      } else {
        restoreParkedStartupReceiptUnlocked({ state });
        const raw = readLocalRecordSource(receipt, 64 * 1024, true);
        if (validReceiptBuffer(raw)) {
          renameSync(receipt, parked);
          moved = true;
          syncStateDirectory(state);
        }
      }
    } finally {
      repairLock.release();
    }
    return await run();
  } finally {
    try {
      if (moved) {
        let repairLock: HeldLock | undefined;
        try {
          repairLock = await acquire(join(state, "service-repair.lock"), {
            label: "the daemon service lock",
            waitMs: 5_000,
            onWait: announceServiceLockWait,
          });
        } catch {
          /* Restore parked receipt even if another caller is waiting on service-repair.lock. */
        }
        try {
          if (!existsSync(receipt) && existsSync(parked)) {
            renameSync(parked, receipt);
          }
        } finally {
          repairLock?.release();
        }
      }
    } finally {
      parkLock.release();
    }
  }
}

/** Evidence captured before `systemctl --user start` that startup recovery will run and exit. */
export interface PreStartRestorableProof {
  readonly recoveryPath: string;
  readonly previousVersion: string;
  readonly priorMainPid: number;
  readonly priorLifetime: ReturnType<typeof readLifetimeRecord>;
}

function parseSystemdMainPid(run: NativeRun, unit: string, env: NodeJS.ProcessEnv): { activeState: string; mainPid: number } | undefined {
  let res;
  try {
    res = run("systemctl", ["--user", "--no-ask-password", "--no-pager", "show", unit, "--property=ActiveState", "--property=MainPID"], env, 5_000);
  } catch {
    return undefined;
  }
  if (res.status !== 0) return undefined;
  let activeState = "";
  let mainPid = -1;
  for (const line of res.stdout.split("\n")) {
    if (line.startsWith("ActiveState=")) activeState = line.slice("ActiveState=".length).trim();
    else if (line.startsWith("MainPID=")) {
      const raw = line.slice("MainPID=".length).trim();
      if (/^(?:0|[1-9][0-9]*)$/.test(raw) && Number.isSafeInteger(Number(raw))) mainPid = Number(raw);
    }
  }
  return activeState && mainPid >= 0 ? { activeState, mainPid } : undefined;
}

/**
 * Inspect `<home>/update-recovery.json` before `systemctl --user start` to establish whether a
 * restorable interrupted update is pending for the default machine daemon. A `restoring` record
 * is eligible too: startup resumes it when the snapshot is valid and its recorded owner is gone.
 * Any ambiguity returns `undefined`.
 */
export function capturePreStartRestorableProof(
  paths: Pick<DaemonPaths, "lock">,
  daemonHome: string | undefined,
  unit: string,
  opts: {
    readonly homeDir?: string;
    readonly run?: NativeRun;
    readonly serviceEnv?: NodeJS.ProcessEnv;
    readonly lookupOwner?: (pid: number) => string | undefined;
  } = {},
): PreStartRestorableProof | undefined {
  if (daemonHome !== undefined) return undefined;
  const home = opts.homeDir ?? homeCotalDir();
  const recoveryPath = join(home, "update-recovery.json");
  let raw: Buffer | undefined;
  try { raw = readLocalRecordSource(recoveryPath, 64 * 1024, true); }
  catch { return undefined; }
  if (!raw) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw.toString("utf8")); }
  catch { return undefined; }
  if (!parsed || typeof parsed !== "object") return undefined;
  const candidate = parsed as UpdateRecovery;
  if (candidate.v !== 1 || (candidate.phase !== "replacing" && candidate.phase !== "verified-ready" && candidate.phase !== "restoring")) return undefined;
  if (typeof candidate.previous !== "string" || !candidate.previous) return undefined;
  if (typeof candidate.snapshot !== "string" || !candidate.snapshot) return undefined;
  if (!recoveryOwner(candidate)) return undefined;
  const disposition = recoveryDisposition(candidate, Date.now(), opts.lookupOwner ?? recoveryProcessStartToken);
  if (disposition.action !== "restore") return undefined;
  const run = opts.run ?? nativeRun;
  const env = opts.serviceEnv ?? daemonUserServiceEnv();
  const shown = parseSystemdMainPid(run, unit, env);
  return {
    recoveryPath,
    previousVersion: candidate.previous,
    priorMainPid: shown?.mainPid ?? 0,
    priorLifetime: readLifetimeRecord(paths.lock),
  };
}

/** Check whether `<home>/update-recovery.json` now holds the exact raw `null` tombstone `clearUpdateRecovery()` writes. */
export function hasPostStartClearedTombstone(recoveryPath: string): boolean {
  let raw: Buffer | undefined;
  try { raw = readLocalRecordSource(recoveryPath, 64 * 1024, true); }
  catch { return false; }
  if (!raw) return false;
  try { return JSON.parse(raw.toString("utf8")) === null; }
  catch { return false; }
}

export type SystemdStartRefusalStyle = "unit-control" | "daemon-restart";

export interface SystemdStartupRecoveryWaitDeps {
  readonly run?: NativeRun;
  readonly serviceEnv?: NodeJS.ProcessEnv;
  readonly refusalStyle?: SystemdStartRefusalStyle;
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly query?: typeof queryDaemon;
  readonly readRecovery?: () => UpdateRecovery | undefined;
  readonly birth?: typeof processBirth;
}

function unconfirmedStartFailure(style: SystemdStartRefusalStyle, unit: string, detail?: string): CommandFailure {
  if (style === "unit-control") {
    return new CommandFailure(
      "unknown",
      "OPERATION_UNKNOWN",
      `the native start request did not confirm completion${detail ? ` (${detail})` : ""}; it was not retried`,
      { target: { unit, operation: "start" } },
    );
  }
  return new CommandFailure(
    "unknown",
    "OPERATION_UNKNOWN",
    `the native daemon start did not confirm completion (${detail ?? ""}); it was not retried`,
    { target: { unit }, remedy: "correct the native service error, then run `cotal daemon start`" },
  );
}

/**
 * Submit one native start and observe progress to completion.
 *
 * - `refusalStyle === "unit-control"` (default for `startInstalled` and `startEnabledInstalled`)
 *   preserves `OPERATION_UNKNOWN`, `target: { unit, operation: "start" }`, and exit code `3`
 *   when systemctl cannot confirm completion.
 * - `refusalStyle === "daemon-restart"` (`restartInstalled`) preserves `nativeRun`'s
 *   `DEPENDENCY_UNAVAILABLE` timeout/signal refusal and `restartInstalled`'s `OPERATION_UNKNOWN`
 *   non-zero status refusal.
 *
 * When pre-start restorable proof holds, both `.update-closure.lock` (if held via
 * `claimSuspendableDaemonClosure`) and `service-repair.lock` (if passed via `suspendServiceLock`)
 * are suspended across `systemctl --user start` AND the post-start recovery wait so neither lock is
 * held across the wait. On proven recovery, returns `{ recoveredVersion: previous }`.
 */
export async function startSystemdDaemonUnit(
  paths: DaemonPaths,
  daemonHome: string | undefined,
  unit: string,
  deps: SystemdStartupRecoveryWaitDeps & {
    readonly homeDir?: string;
    readonly lookupOwner?: (pid: number) => string | undefined;
    readonly suspendServiceLock?: <T>(fn: () => Promise<T>, remainingBudgetMs?: () => number) => Promise<T>;
    readonly onStartupProgress?: () => void;
  } = {},
): Promise<{ readonly recoveredVersion?: string }> {
  const style = deps.refusalStyle ?? "unit-control";
  const inspectRun = deps.run ?? nativeRun;
  const env = deps.serviceEnv ?? daemonUserServiceEnv();
  const preProof = capturePreStartRestorableProof(paths, daemonHome, unit, {
    homeDir: deps.homeDir,
    run: inspectRun,
    serviceEnv: env,
    lookupOwner: deps.lookupOwner,
  });

  const waitMs = deps.waitMs ?? DAEMON_SYSTEMD_RECOVERY_WAIT_MS;
  let budgetDeadline = Date.now() + DAEMON_SYSTEMD_START_TIMEOUT_MS + waitMs;
  const remainingBudgetMs = () => Math.max(0, budgetDeadline - Date.now());

  const runStartAndWait = async (): Promise<{ readonly recoveredVersion?: string }> => {
    const began = Date.now();
    let startFailed = false;
    let startDetail = "";
    if (!deps.run) {
      const outcome = await observeSystemdStart(unit, env, DAEMON_SYSTEMD_START_TIMEOUT_MS, workerStartupSilenceMs, ms => {
        budgetDeadline += ms;
        deps.onStartupProgress?.();
      });
      startFailed = outcome.failed;
      startDetail = outcome.detail;
    } else if (style === "unit-control") {
      try {
        const outcome = deps.run!("systemctl", ["--user", "--no-ask-password", "--no-pager", "start", unit], env, DAEMON_SYSTEMD_START_TIMEOUT_MS);
        startFailed = outcome.status !== 0;
        startDetail = "";
      } catch {
        throw unconfirmedStartFailure("unit-control", unit);
      }
    } else {
      const outcome = inspectRun("systemctl", ["--user", "--no-ask-password", "--no-pager", "start", unit], env, DAEMON_SYSTEMD_START_TIMEOUT_MS);
      startFailed = outcome.status !== 0;
      startDetail = outcome.detail;
    }

    if (!startFailed) return {};
    const unconfirmed = () => brokenServiceNode(paths.state, readReceipt(paths), daemonHome) ?? toldStartFailure(paths, unit, began) ?? unconfirmedStartFailure(style, unit, startDetail);
    if (!preProof || !hasPostStartClearedTombstone(preProof.recoveryPath)) throw unconfirmed();

    const pollMs = deps.pollMs ?? 200;
    const query = deps.query ?? queryDaemon;
    const readRec = deps.readRecovery ?? readUpdateRecovery;
    const birth = deps.birth ?? processBirth;
    const deadline = Math.min(budgetDeadline, Date.now() + waitMs);
    for (;;) {
      try {
        if (readRec() === undefined && hasPostStartClearedTombstone(preProof.recoveryPath)) {
          const shown = parseSystemdMainPid(inspectRun, unit, env);
          if (shown && shown.activeState === "active" && shown.mainPid > 0 && shown.mainPid !== preProof.priorMainPid) {
            const lifetime = readLifetimeRecord(paths.lock);
            const freshLifetime =
              Boolean(lifetime?.start) &&
              lifetime!.pid === shown.mainPid &&
              birth(lifetime!.pid) === lifetime!.start &&
              !(preProof.priorLifetime?.pid === lifetime!.pid && preProof.priorLifetime?.start === lifetime!.start);
            if (freshLifetime) {
              const reply = await query({ paths, timeoutMs: Math.min(2_000, Math.max(250, deadline - Date.now())) });
              if (
                reply.ok &&
                reply.result.pid === shown.mainPid &&
                reply.result.version === preProof.previousVersion &&
                reply.result.protocol === DAEMON_PROTOCOL_VERSION &&
                birth(shown.mainPid) === lifetime!.start &&
                readRec() === undefined
              ) {
                return { recoveredVersion: preProof.previousVersion };
              }
            }
          }
        }
      } catch (error) {
        if (!(error instanceof EndpointRefusal && (error.code === "NOT_RUNNING" || error.code === "PEER_NOT_LOCK_OWNER"))) {
          if (Date.now() >= deadline) throw unconfirmed();
        }
      }
      if (Date.now() >= deadline) throw unconfirmed();
      await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  };

  if (!preProof) return await runStartAndWait();
  const suspendClosure = <T>(fn: () => Promise<T>): Promise<T> =>
    activeDaemonClosureScope ? activeDaemonClosureScope.suspend(fn, remainingBudgetMs) : fn();
  return await (deps.suspendServiceLock
    ? deps.suspendServiceLock(() => suspendClosure(runStartAndWait), remainingBudgetMs)
    : suspendClosure(runStartAndWait));
}
