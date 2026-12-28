/**
 * A background service of this user that an earlier Cotal registered and that no record describes any more, because Cotal's folder
 * was deleted or its installation was taken apart by hand. No Cotal command could start, stop or remove it. On macOS and Windows a
 * new install takes it over and an uninstall removes it. Its name is not enough for either: its job and its definition each have to
 * be ones Cotal generates for this user and this daemon home. Linux restores the record of an exact surviving unit instead
 * (install.ts, recoveredLinuxUnit).
 */
import { dirname, join } from "node:path";
import { acquireLockAsync, mkSecretDir } from "@cotal-ai/core";
import { darwinLaunchdJob } from "@cotal-ai/seat";
import { codeSpan, CommandFailure } from "@cotal-ai/workspace";
import { openVerified } from "./client.js";
import { EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { daemonCommandCopy } from "./guidance.js";
import { launchAgentLabel } from "./install-darwin.js";
import { pendingNativeInstall } from "./install-native-intent.js";
import { leftoverChanged } from "./install-native-run.js";
import { readReceipt, writeReceipt } from "./install-receipt.js";
import { nativeInstallPlan, nativeService, type NativePlan, type NativeService, type UnitReceipt } from "./install.js";
import { excludeLifetime } from "./lifetime.js";
import { removeAllServiceRecords } from "./service-records.js";
import { serviceEnded } from "./service-stop.js";

export interface Leftover {
  /** It is the very service this install would write, so only its record is missing. */
  readonly same: boolean;
  /** The definition and the registration as they were read. Only these may be removed. */
  readonly seen: string;
}

/** What a macOS or Windows adapter does with a service that no record describes. */
export interface LeftoverControls {
  /** Remove the job and the definition that `plan` found. It reads both again first, and refuses when either changed. */
  removeLeftover(plan: Pick<NativePlan, "unit" | "unitPath" | "leftover">, daemonHome: string | undefined): void;
}

/** How long a service may take to end once its job is gone. macOS gives it up to 90 seconds. */
const LEFTOVER_END_MS = 100_000;

function inUse(daemonHome: string | undefined, why: string): CommandFailure {
  return new CommandFailure("refused", "CONFLICT", `Cotal has no record of the background service on this computer, and ${why}. Nothing was changed.`, {
    native: { code: "LEFTOVER_IN_USE" },
    remedy: `to end that service with its agents, run ${codeSpan(daemonCommandCopy("uninstall", daemonHome))}, then set up again`,
  });
}

/** Whether a service goes on running after its folder was deleted. The lock it holds was deleted too, so it can't be reached any more. */
async function lostItsLock(paths: DaemonPaths): Promise<boolean> {
  try { (await openVerified({ paths })).destroy(); return false; }
  catch (error) { return error instanceof EndpointRefusal && error.code === "PEER_NOT_LOCK_OWNER"; }
}

/** Setting up ends a running service that nobody asked to stop. So that service has to keep new agents out until it has ended, and the
 *  list it gives while it does has to prove that none runs. One that doesn't run has to have let go of the lock it holds for as long as
 *  it lives, and none of its agent hosts may still have an agent. The result lets new agents in again. */
async function holdIdleService(paths: DaemonPaths, daemonHome: string | undefined): Promise<() => void> {
  // Loaded here: the launch check runs install.ts in a worker, and this module reaches the whole program.
  const { holdServiceAgents, provesNoAgents, runningAgentNames } = await import("./service-manage.js");
  const unsure = "agents may be running on it";
  const hold = await holdServiceAgents(paths, {});
  if (!hold) throw inUse(daemonHome, unsure);
  try {
    if (hold.running ? !provesNoAgents(hold.status ?? {}) : !await serviceEnded(paths, 0)) throw inUse(daemonHome, unsure);
    if (!hold.running && (await runningAgentNames(paths, {}, daemonHome))?.lines.length) throw inUse(daemonHome, "agents are running on it");
    return hold.release;
  } catch (error) { hold.release(); throw error; }
}

/** Remove the service that `plan` found. The caller holds the service lock. */
async function removeFound(paths: DaemonPaths, daemonHome: string | undefined, service: NativeService, plan: NativePlan): Promise<void> {
  if (readReceipt(paths) || pendingNativeInstall(paths)) throw leftoverChanged();
  service.removeLeftover(plan, daemonHome);
  if (!await serviceEnded(paths, LEFTOVER_END_MS).catch(() => false)) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the old background service is no longer registered, but it did not confirm that it ended; nothing else was set up", {
    native: { code: "LEFTOVER_END_UNCONFIRMED" }, remedy: "run the same command again in a minute. If it still refuses, restart the computer first",
  });
}

/** Take over what an earlier Cotal left under this service's name. True when that service is this install's own and is running again
 *  with its record restored, so there is nothing left to install. The caller holds the service lock. */
export async function takeOverLeftover(paths: DaemonPaths, service: NativeService, plan: NativePlan, receipt: UnitReceipt): Promise<boolean> {
  if (!plan.leftover) return false;
  if (plan.leftover.same) {
    // Only launchd keeps such a service running. The question takes time, so what the plan found is verified again.
    if (service.mechanism === "launchd-agent") {
      if (await lostItsLock(paths)) throw inUse(receipt.daemonHome, "its folder was deleted while it was running");
      service.check(receipt);
    }
    writeReceipt(paths, receipt);
    service.finishInstall(receipt);
    service.start(receipt, true);
    return true;
  }
  const release = await holdIdleService(paths, receipt.daemonHome);
  try { await removeFound(paths, receipt.daemonHome, service, plan); }
  finally { release(); }
  return false;
}

/** Whether the service that answers is one an install takes over. Only launchd starts a service whose record is gone. */
export function answersAsLeftover(paths: DaemonPaths, daemonHome: string | undefined, pid: number | undefined): boolean {
  if (process.platform !== "darwin" || pid === undefined) return false;
  const job = darwinLaunchdJob(launchAgentLabel(daemonHome));
  return job.state === "loaded" && job.job.pid === pid && nativeInstallPlan(nativeService()!, paths, daemonHome).leftover !== undefined;
}

/** End the agent hosts that kept running and remove this home's local records, as every uninstall does. */
async function endHostsAndRecords(paths: DaemonPaths, daemonHome: string | undefined): Promise<string[]> {
  const { stopIndependentManagers } = await import("./manager-unit-offline.js");
  let lifetime: ReturnType<typeof excludeLifetime> | undefined;
  try {
    lifetime = excludeLifetime(paths.lock);
    await stopIndependentManagers(paths, daemonHome);
    return removeAllServiceRecords(daemonHome ?? dirname(paths.state));
  } catch (error) {
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the old background service was removed, but the cleanup after it did not finish: agent hosts may still run and local records may remain", { cause: error, remedy: "restart the computer, then set up again" });
  } finally { lifetime?.release(); }
}

/** Remove a service that no record describes, because the person asked for it. Like any uninstall, this does not ask about its agents.
 *  Undefined when there is none, or when a record says what to remove. `allowed` may still refuse once nothing else can change it. */
export async function uninstallLeftover(paths: DaemonPaths, daemonHome: string | undefined, dry: boolean, allowed?: () => Promise<void>) {
  if (process.platform === "linux") return undefined;
  const service = nativeService()!;
  const find = () => {
    const plan = readReceipt(paths) || pendingNativeInstall(paths) ? undefined : nativeInstallPlan(service, paths, daemonHome);
    return plan?.leftover ? plan : undefined;
  };
  const found = find();
  if (!found) return undefined;
  const { mechanism, unit, unitPath } = found;
  if (dry) return { mechanism, unit, unitPath, unrecorded: true as const, state: "would-remove" as const };
  mkSecretDir(paths.state);
  const lock = await acquireLockAsync(join(paths.state, "service-repair.lock"));
  try {
    // Another command may have recorded or removed it while this one waited. The usual uninstall then says what is there.
    const plan = find();
    if (!plan) return undefined;
    await allowed?.();
    await removeFound(paths, daemonHome, service, plan);
    return { mechanism, unit, unitPath, unrecorded: true as const, state: "removed" as const, removedServiceRecords: await endHostsAndRecords(paths, daemonHome) };
  } finally { lock.release(); }
}
