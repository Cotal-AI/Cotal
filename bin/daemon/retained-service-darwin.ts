/** The macOS half of a service move that keeps its hosted Managers. Each Manager has its own LaunchAgent, so only the service's job is replaced. */
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { darwinLaunchdJob } from "@cotal-ai/seat";
import { assertSystemdSource } from "./install-cli-helpers.js";
import { launchAgentLabel, launchAgentService } from "./install-darwin.js";
import { nativeRun } from "./install-native-run.js";
import { processBirth } from "./lifetime.js";
import type { UnitReceipt } from "./install.js";

const LAUNCHCTL = "/bin/launchctl";
/** The plist gives the service 90 seconds to close its work. */
const UNLOAD_MS = 95_000;
const LOAD_MS = 10_000;

/** The receipt names this daemon home's plist and its bytes. Says nothing about the loaded job. */
export function assertRecordedLaunchAgent(home: string | undefined, receipt: UnitReceipt): void {
  const label = launchAgentLabel(home);
  if (receipt.daemonHome !== home || receipt.unit !== label || receipt.unitPath !== join(homedir(), "Library", "LaunchAgents", `${label}.plist`))
    throw new Error("the recorded LaunchAgent is not this daemon home's");
  assertSystemdSource(receipt.unitPath, receipt.unitSha256);
}

/** The process launchd runs from the recorded plist, or 0. Refuses a loaded job whose command is not that plist's. */
export function launchAgentPid(receipt: UnitReceipt): number {
  launchAgentService(nativeRun).check(receipt);
  const found = darwinLaunchdJob(receipt.unit);
  return found.state === "loaded" ? found.job.pid ?? 0 : 0;
}

/**
 * Unload the service's job. True once launchd has no such job and the old process is gone, so nothing starts it again.
 * launchctl can report a slow close as unfinished, so its status is not the answer; the job and the process are.
 */
export async function unloadLaunchAgent(receipt: UnitReceipt, owner?: { readonly pid: number; readonly birth: string }): Promise<boolean> {
  const found = darwinLaunchdJob(receipt.unit);
  if (found.state === "unavailable" || (found.state === "loaded" && owner && found.job.pid !== owner.pid)) return false;
  const deadline = Date.now() + UNLOAD_MS;
  if (found.state === "loaded") {
    try { nativeRun(LAUNCHCTL, ["bootout", `gui/${process.getuid!()}/${receipt.unit}`], undefined, UNLOAD_MS); }
    catch { /* The checks below decide. */ }
  }
  while (darwinLaunchdJob(receipt.unit).state !== "absent" || (owner && processBirth(owner.pid) === owner.birth)) {
    if (Date.now() >= deadline) return false;
    await delay(100);
  }
  return true;
}

/** Load the plist on disk unless a job already has the label. launchd can refuse for a moment after an unload. */
export async function loadLaunchAgent(receipt: UnitReceipt): Promise<void> {
  const deadline = Date.now() + LOAD_MS;
  while (darwinLaunchdJob(receipt.unit).state !== "loaded") {
    const load = nativeRun(LAUNCHCTL, ["bootstrap", `gui/${process.getuid!()}`, receipt.unitPath]);
    if (load.status === 0) return;
    if (Date.now() >= deadline) throw new Error(`launchctl did not load the background service (${load.detail})`);
    await delay(250);
  }
}
