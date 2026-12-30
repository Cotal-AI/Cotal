/**
 * Stop and start of the recorded background service. A stop turns automatic start off and then
 * stops. A start turns it back on. The marker records that the person stopped it, and only a start
 * that was proven clears it.
 */
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acquireLockAsync } from "@cotal-ai/core";
import { submitSystemdUnitRegistration } from "@cotal-ai/cli/service-systemd";
import { CommandFailure } from "@cotal-ai/workspace";
import { daemonUserServiceEnv, EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { openVerified } from "./client.js";
import { excludeLifetime, processBirth, readLifetimeRecord } from "./lifetime.js";
import { nativeRun, stopIncomplete } from "./install-native-run.js";
import { readSourceEdit } from "./install-source-edit.js";
import { assertDesktopSetupComplete } from "./desktop-setup.js";
import { prepareLinuxAccountResume, recordedUnit, requestInstalledDaemon, restartWindowsInstalled, resumeSourceEdit, withRecoveredVersion, type DaemonStartPlan, type NativeService, type UninstallPlan, type UnitReceipt } from "./install.js";
import { system32 } from "./install-win32.js";
import { assertServiceNodeRuns } from "./install-service-node.js";
import { claimSuspendableServiceRepairLock, startSystemdDaemonUnit } from "./startup-recovery.js";
import { clearPersonStop, markPersonStop, personStopped } from "./install-linux-autostart.js";
export { clearPersonStop, personStopped } from "./install-linux-autostart.js";

/** Start only the recorded, unchanged service. This does not restart an already-running daemon.
 *  `resume` turns automatic start back on. `cotal daemon start`, setup and the app's Start pass it,
 *  so a service the person stopped starts again and stays set to start on its own. */
export async function startInstalled(paths: DaemonPaths, daemonHome: string | undefined, expectedVersion?: string, report?: (detail: string) => void, resume = false, probe?: { service?: NativeService; windows?: true; windowsFailure?: unknown }, resumeAccountInstall?: boolean, restoreRegistration = false): Promise<DaemonStartPlan> {
  if (process.platform === "linux" && !readSourceEdit(paths.state)?.retainedMove) await resumeSourceEdit(paths, daemonHome);
  const lock = await claimSuspendableServiceRepairLock(join(paths.state, "service-repair.lock"));
  try {
  assertDesktopSetupComplete();
  if (process.platform === "win32" || probe?.windowsFailure !== undefined || probe?.windows) {
    try {
      if (probe?.windowsFailure !== undefined) throw probe.windowsFailure;
      const started = await restartWindowsInstalled(paths, daemonHome, expectedVersion, report, true, resume, restoreRegistration);
      if (resume) clearPersonStop(paths);
      return started;
    } catch (error) {
      if (!(error instanceof CommandFailure) || (error.cause !== "disabled" && error.cause !== "enabled" && error.cause !== "untouched" && error.cause !== "unread")) throw error;
      const message = error.message;
      if (error.cause === "untouched") throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `${message}. Automatic start is still on, so Windows tries again within a minute.`, { remedy: "run `cotal daemon status` to see whether it runs by then", native: error.native, cause: error });
      if (error.cause === "unread") throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `${message}. Cotal couldn't check whether automatic start is still on.`, { remedy: "run `cotal daemon status` to see whether it runs", native: error.native, cause: error });
      const settled = error.cause === "disabled";
      const ended = settled
        ? `Nothing was started. ${message} Automatic start is off. Run \`cotal daemon start\` again.`
        : `${message} Automatic start is on, and it could not be turned off. Run \`cotal daemon stop\` to turn it off, or \`cotal daemon start\` to start it.`;
      const remedy = settled ? "run `cotal daemon start` again" : "run `cotal daemon stop` to turn it off, or `cotal daemon start` to start it";
      throw new CommandFailure("unknown", "OPERATION_UNKNOWN", ended, { remedy, native: error.native, cause: error });
    }
  }
  const recorded = recordedUnit(paths, daemonHome);
  const { receipt, plan } = recorded;
  const service = probe?.service ?? recorded.service;
  // It would only fail and be tried again and again, so nothing is turned on for it.
  if (!service) assertServiceNodeRuns(paths, receipt, daemonHome);
  let automaticOn = false;
  if (!service && resume && process.platform === "linux") {
    let state = resumeAccountInstall ? prepareLinuxAccountResume(recorded) : undefined;
    if (state === undefined) {
      const read = nativeRun("systemctl", ["--user", "--no-ask-password", "--no-pager", "show", plan.unit, "--property=UnitFileState", "--value"], daemonUserServiceEnv());
      if (read.status !== 0) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `systemctl --user show ${plan.unit} did not confirm UnitFileState (${read.detail}); nothing was started`);
      state = read.stdout.trim();
    }
    if (state === "disabled") submitSystemdUnitRegistration("enable", plan.unit);
    else if (state !== "enabled" && state !== "static") throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `the recorded service ${plan.unit} is ${state || "unreadable"}; automatic start was not changed and it was not started`);
    automaticOn = true;
  }
  let recoveredVersion: string | undefined;
  try {
    if (service) service.start(receipt, resume);
    else ({ recoveredVersion } = await startSystemdDaemonUnit(paths, daemonHome, plan.unit, {
      refusalStyle: "unit-control",
      serviceEnv: process.env,
      suspendServiceLock: lock.suspend,
    }));
    if (service && resume) {
      try { automaticOn = service.isEnabled?.(receipt) === true; }
      catch (error) {
        // The start returned, so automatic start was turned on. A failed re-read must not leave the stop marker on a running service.
        clearPersonStop(paths);
        throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the service started, but automatic start could not be read", { cause: error });
      }
    }
    if (service && resume && !automaticOn) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the service started, but automatic start was not confirmed on", { remedy: "run `cotal daemon start` again" });
  } catch (error) {
    if (error instanceof CommandFailure && error.message === "the service started, but automatic start could not be read") throw error;
    if (resume && personStopped(paths)) {
      try {
        if (service) await service.stop(receipt);
        else submitSystemdUnitRegistration("disable", plan.unit);
        automaticOn = false;
      } catch { automaticOn = true; }
    } else if (service && resume && service.isEnabled) {
      try { automaticOn = service.isEnabled(receipt) === true; } catch { automaticOn = false; }
    }
    if (automaticOn) clearPersonStop(paths);
    if (!automaticOn && resume && personStopped(paths) && error instanceof CommandFailure) {
      throw new CommandFailure(error.outcome, error.code, `${error.message} Automatic start is off. Run \`cotal daemon start\` again.`, { remedy: "run `cotal daemon start` again", native: error.native, cause: error });
    }
    throw resumeStartFailed(error, automaticOn);
  }
  if (resume) clearPersonStop(paths);
  return withRecoveredVersion(plan, recoveredVersion);
  } finally { lock.release(); }
}

/** A resume whose enable already landed. The marker is gone, so the failure has to say automatic start is back on. */
function resumeStartFailed(error: unknown, automaticOn = true): unknown {
  if (!automaticOn || !(error instanceof CommandFailure)) return error;
  return new CommandFailure(error.outcome, error.code, `${error.message} Automatic start is on again, and the service did not start. Run \`cotal daemon start\` again.`, { remedy: error.remedy, native: error.native, cause: error });
}

/** How long a stop waits for another change to the service. It then goes ahead. */
const STOP_LOCK_WAIT_MS = 10_000;
/** How long the service may take to end by itself before Cotal ends its process. */
const STOP_GRACE_MS = 15_000;
const STOP_KILL_WAIT_MS = 10_000;

type Autostart = "on" | "off" | "unknown";

export interface StoppedService extends UninstallPlan {
  /** Anything but "off" means the system did not confirm that the service stays stopped, so it may start again by itself. */
  readonly autostart: Autostart;
  /** Spaces whose agent host did not confirm that it ended. */
  readonly unconfirmed: readonly string[];
}

/** The recorded service. A change to it that is unfinished or still running does not keep a stop from reading what is recorded, and
 *  neither does a folder on the way to its file that other accounts can change. The file itself still has to be the recorded one. */
export function serviceToStop(paths: DaemonPaths, daemonHome: string | undefined, recover = false): ReturnType<typeof recordedUnit> {
  try { return recordedUnit(paths, daemonHome, undefined, recover); }
  catch (error) {
    try { return recordedUnit(paths, daemonHome, undefined, recover, true, undefined, undefined, true); }
    catch { throw error; }
  }
}

/** Whether no service of this home is running. A service holds the lifetime lock for as long as it lives, whatever its socket says. */
export async function serviceEnded(paths: DaemonPaths, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { excludeLifetime(paths.lock).release(); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      if (!(error instanceof EndpointRefusal) || error.code !== "LOCK_HELD") throw error;
    }
    if (Date.now() >= deadline) return false;
    await delay(100);
  }
}

/** Whether the recorded service has ended, for a caller that gets no answer from it. A terminal with another `XDG_RUNTIME_DIR` gets
 *  none from a running service either, so only the lock and the system together prove it. What can't be read proves nothing. */
export async function recordedServiceEnded(paths: DaemonPaths, daemonHome: string | undefined): Promise<boolean> {
  try {
    const { receipt, service } = serviceToStop(paths, daemonHome, true);
    if (!await serviceEnded(paths, 0)) return false;
    if (service) return service.stopped(receipt);
    const read = nativeRun("systemctl", ["--user", "--no-ask-password", "--no-pager", "show", receipt.unit, "--property=ActiveState", "--value"], daemonUserServiceEnv());
    return read.status === 0 && ["inactive", "failed"].includes(read.stdout.trim());
  } catch { return false; }
}

/** End the process that holds this home's lifetime lock, and no other: its start time has to match the one it recorded. */
function endServiceProcess(paths: DaemonPaths): void {
  const owner = readLifetimeRecord(paths.lock);
  if (!owner?.start || owner.pid === process.pid || processBirth(owner.pid) !== owner.start) return;
  try {
    if (process.platform === "win32") nativeRun(system32("taskkill.exe"), ["/T", "/F", "/PID", String(owner.pid)]);
    else process.kill(owner.pid, "SIGKILL");
  } catch { /* The next look at the lifetime lock says whether it ended. */ }
}

/** Turn automatic start off. Only a service that is not the recorded one refuses; anything else is reported and the stop goes on. */
function turnOffAutostart(service: NativeService | undefined, receipt: UnitReceipt): Autostart {
  try {
    if (service) { service.prepareStop(receipt); return "off"; }
    submitSystemdUnitRegistration("disable", receipt.unit);
  } catch (error) {
    if (error instanceof CommandFailure && error.code === "CONFLICT") throw error;
    if (service) {
      const autostart = error instanceof CommandFailure ? (error.native?.detail as { autostart?: Autostart } | undefined)?.autostart : undefined;
      return autostart ?? "unknown";
    }
  }
  try {
    const read = nativeRun("systemctl", ["--user", "--no-ask-password", "--no-pager", "show", receipt.unit, "--property=UnitFileState", "--value"], daemonUserServiceEnv());
    const state = read.status === 0 ? read.stdout.trim() : "";
    return state === "disabled" || state === "static" ? "off" : state === "enabled" ? "on" : "unknown";
  } catch { return "unknown"; }
}

/** Ask the running service to end. Windows ends a task without letting its process finish, so Cotal asks first. */
async function askServiceToEnd(paths: DaemonPaths): Promise<void> {
  const socket = await openVerified({ paths, timeoutMs: 5000 });
  socket.on("error", () => {});
  try {
    await requestInstalledDaemon(socket, "daemon-stop", false, STOP_GRACE_MS);
    // The service may close the connection as its answer.
    await requestInstalledDaemon(socket, "daemon-stop", true).catch(() => undefined);
  } finally { socket.destroy(); }
  await serviceEnded(paths, STOP_GRACE_MS);
}

async function endNatively(paths: DaemonPaths, service: NativeService | undefined, receipt: UnitReceipt): Promise<void> {
  if (service) {
    // A service that cannot be asked is ended without its answer.
    if (service.mechanism === "scheduled-task") await askServiceToEnd(paths).catch(() => undefined);
    await service.finishStop(receipt);
    return;
  }
  const stopped = nativeRun("systemctl", ["--user", "--no-ask-password", "--no-pager", "stop", receipt.unit], daemonUserServiceEnv(), STOP_GRACE_MS);
  if (stopped.status !== 0) throw stopIncomplete("STOP_END_UNCONFIRMED", "unknown", receipt.unit);
}

/** Stop the recorded service because a person asked for it. This does not depend on what the service answers, on its agents or on
 *  another change that is still running: a service that does not end by itself in time has its process ended. It refuses only when
 *  the service registered with the system is not the recorded one. The installation, the sign-in and the spaces stay, and
 *  `cotal daemon start` turns automatic start back on. An update never uses this. `allowed` may still refuse before anything changes.
 *  `locked` is a caller that holds the service lock already. */
export async function stopInstalled(paths: DaemonPaths, daemonHome: string | undefined, serviceOverride?: NativeService, allowed?: () => void, locked = false): Promise<StoppedService> {
  const lock = locked ? undefined : await acquireLockAsync(join(paths.state, "service-repair.lock"), { waitMs: STOP_LOCK_WAIT_MS }).catch(() => undefined);
  try {
    const recorded = serviceToStop(paths, daemonHome);
    allowed?.();
    const { receipt, plan } = recorded;
    const service = serviceOverride ?? recorded.service;
    let autostart = turnOffAutostart(service, receipt);
    let failure: unknown;
    try { await endNatively(paths, service, receipt); }
    catch (error) { failure = error; }
    if (!await serviceEnded(paths, failure === undefined ? STOP_GRACE_MS : 0)) {
      endServiceProcess(paths);
      if (!await serviceEnded(paths, STOP_KILL_WAIT_MS)) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the background service is still running. Cotal asked it to stop and then could not end its process", {
        remedy: "end the process in your system's task manager", native: { code: "STOP_END_UNCONFIRMED", detail: { autostart } }, cause: failure,
      });
      // The supervisor may start a service whose process it did not end itself.
      if (failure !== undefined) await endNatively(paths, service, receipt).catch(() => { autostart = "unknown"; });
    }
    // Loaded here: the launch check runs install.ts in a worker, and this module reaches the whole program.
    const { endIndependentManagers } = await import("./manager-unit-offline.js");
    const held = excludeLifetime(paths.lock);
    let unconfirmed: string[];
    try { unconfirmed = await endIndependentManagers(paths, daemonHome, STOP_GRACE_MS); }
    finally { held.release(); markPersonStop(paths); }
    return { ...plan, autostart, unconfirmed };
  } finally { lock?.release(); }
}
