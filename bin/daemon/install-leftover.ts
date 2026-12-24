/**
 * A background service of this user that an earlier Cotal registered and that no record describes any more, because Cotal's folder
 * was deleted or its installation was taken apart by hand. No Cotal command could start, stop or remove it. On macOS and Windows a
 * new install takes it over and an uninstall removes it. Its name alone is not enough for either: it has to run Cotal's own service
 * as this user. Linux restores the record of an exact surviving unit instead (install.ts, recoveredLinuxUnit).
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { acquireLockAsync } from "@cotal-ai/core";
import { darwinLaunchdJob } from "@cotal-ai/seat";
import { CommandFailure } from "@cotal-ai/workspace";
import type { DaemonPaths } from "./endpoint.js";
import { launchAgentLabel } from "./install-darwin.js";
import { pendingNativeInstall } from "./install-native-intent.js";
import { readReceipt, writeReceipt } from "./install-receipt.js";
import { nativeInstallPlan, nativeService, type NativePlan, type NativeService, type UnitReceipt } from "./install.js";
import { removeAllServiceRecords } from "./service-records.js";
import { serviceEnded } from "./service-stop.js";

/** `same` is the very service this install would write, so only its record is missing. `other` is another one of Cotal's. */
export type Leftover = "same" | "other";

/** What a macOS or Windows adapter does with a service that no record describes. */
export interface LeftoverControls {
  /** Remove the job and its definition, which `plan` found to be Cotal's own. */
  removeLeftover(plan: Pick<NativePlan, "unit" | "unitPath">): void;
}

/** How long a service may take to end once its job is gone. macOS gives it up to 90 seconds. */
const LEFTOVER_END_MS = 100_000;

/** Remove a leftover service. One whose agents are running stays, because nobody asked to stop them. */
async function clearLeftover(paths: DaemonPaths, daemonHome: string | undefined, service: NativeService, plan: NativePlan): Promise<void> {
  // Loaded here: the launch check runs install.ts in a worker, and this module reaches the whole program.
  const { runningAgentNames } = await import("./service-manage.js");
  const agents = await runningAgentNames(paths, {}, daemonHome);
  if (agents?.running && agents.lines.length) throw new CommandFailure("refused", "CONFLICT", "agents are running on a background service that Cotal has no record of; nothing was changed", {
    remedy: "stop those agents, then run this again",
  });
  service.removeLeftover(plan);
  if (!await serviceEnded(paths, LEFTOVER_END_MS)) throw new CommandFailure("refused", "CONFLICT", "a background service that Cotal did not register is still running, so no other one was set up", {
    remedy: "end that service, then run this again",
  });
}

/** Take over what an earlier Cotal left under this service's name. True when that service is this install's own and is running again
 *  with its record restored, so there is nothing left to install. */
export async function takeOverLeftover(paths: DaemonPaths, service: NativeService, plan: NativePlan, receipt: UnitReceipt): Promise<boolean> {
  if (plan.leftover === "other") await clearLeftover(paths, receipt.daemonHome, service, plan);
  if (plan.leftover !== "same") return false;
  writeReceipt(paths, receipt);
  service.finishInstall(receipt);
  service.start(receipt, true);
  return true;
}

/** Whether the service that answers is one an install takes over. Only launchd starts a service whose record is gone. */
export function answersAsLeftover(paths: DaemonPaths, daemonHome: string | undefined, pid: number | undefined): boolean {
  if (process.platform !== "darwin" || pid === undefined) return false;
  const job = darwinLaunchdJob(launchAgentLabel(daemonHome));
  return job.state === "loaded" && job.job.pid === pid && nativeInstallPlan(nativeService()!, paths, daemonHome).leftover !== undefined;
}

/** Remove a service that no record describes. Undefined when there is none, or when a record says what to remove. */
export async function uninstallLeftover(paths: DaemonPaths, daemonHome: string | undefined, dry: boolean) {
  if (process.platform === "linux" || readReceipt(paths) || pendingNativeInstall(paths)) return undefined;
  const service = nativeService()!;
  const plan = nativeInstallPlan(service, paths, daemonHome);
  if (plan.leftover === undefined) return undefined;
  const { mechanism, unit, unitPath } = plan;
  if (dry) return { mechanism, unit, unitPath, unrecorded: true as const, state: "would-remove" as const };
  const lock = existsSync(paths.state) ? await acquireLockAsync(join(paths.state, "service-repair.lock")) : undefined;
  try {
    await clearLeftover(paths, daemonHome, service, plan);
    return { mechanism, unit, unitPath, unrecorded: true as const, state: "removed" as const, removedServiceRecords: removeAllServiceRecords(daemonHome ?? dirname(paths.state)) };
  } finally { lock?.release(); }
}
