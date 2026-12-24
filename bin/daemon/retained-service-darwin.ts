/** The launchd half of a service move that keeps its hosted Managers. Each Manager has its own LaunchAgent, so only the service's job is replaced. */
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { darwinLaunchdJob } from "@cotal-ai/seat";
import { serviceApplicationPath } from "./desktop-path.js";
import { daemonServeArgv, type UnitReceipt } from "./install.js";
import { assertSystemdSource } from "./install-cli-helpers.js";
import { launchAgentLabel, launchAgentService, renderLaunchAgent } from "./install-darwin.js";
import { nativeRun } from "./install-native-run.js";
import { processBirth } from "./lifetime.js";
import type { MoveHost, ServiceProcess } from "./retained-service-host.js";

const LAUNCHCTL = "/bin/launchctl";
/** The plist gives the service 90 seconds to close its work. */
const UNLOAD_MS = 95_000;
const LOAD_MS = 10_000;

/**
 * Unload the service's job. True once launchd has no such job and the old process is gone, so nothing starts it again.
 * launchctl can report a slow close as unfinished, so its status is not the answer; the job and the process are.
 */
async function unload(receipt: UnitReceipt, owner?: ServiceProcess): Promise<boolean> {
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
async function load(receipt: UnitReceipt): Promise<void> {
  const deadline = Date.now() + LOAD_MS;
  while (darwinLaunchdJob(receipt.unit).state !== "loaded") {
    const loaded = nativeRun(LAUNCHCTL, ["bootstrap", `gui/${process.getuid!()}`, receipt.unitPath]);
    if (loaded.status === 0) return;
    if (Date.now() >= deadline) throw new Error(`launchctl did not load the background service (${loaded.detail})`);
    await delay(250);
  }
}

export const darwinMoveHost: MoveHost = {
  mechanism: "launchd-agent",
  render(paths, home, receipt) {
    return renderLaunchAgent({ label: receipt.unit, argv: daemonServeArgv(home), searchPath: serviceApplicationPath(), workingDirectory: homedir(), logPath: join(paths.state, "daemon.log") }).text;
  },
  assertRecorded(_paths, home, receipt) {
    const label = launchAgentLabel(home);
    if (receipt.daemonHome !== home || receipt.unit !== label || receipt.unitPath !== join(homedir(), "Library", "LaunchAgents", `${label}.plist`))
      throw new Error("the recorded LaunchAgent is not this daemon home's");
    assertSystemdSource(receipt.unitPath, receipt.unitSha256);
  },
  assertSource: assertSystemdSource,
  running(receipt, _source, owner) {
    launchAgentService(nativeRun).check(receipt);
    const found = darwinLaunchdJob(receipt.unit);
    return found.state === "loaded" && found.job.pid === owner.pid ? { id: owner.birth } : undefined;
  },
  // launchd keeps the definition it loaded until the job is unloaded.
  publish() {},
  undisturbed: () => true,
  async end(commit, sent, receipt, owner) {
    // The committed hold lasts while its connection is open, so launchd stops a service that still takes no changes.
    await commit(() => {});
    sent();
    return unload(receipt, owner);
  },
  start: load,
  clear: receipt => unload(receipt),
  restart: (_paths, _home, receipt) => load(receipt),
  // launchd keeps the command it loaded, so its process from the recorded plist is the running program.
  runsRecorded(_paths, _home, receipt, source, owner) { return this.running(receipt, source, owner) !== undefined; },
};
