import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { inspectLock } from "@cotal-ai/core";
import { darwinLaunchdJob } from "@cotal-ai/seat";
import { CommandFailure } from "@cotal-ai/workspace";
import { join } from "node:path";
import { daemonUnitName, daemonUserServiceEnv, type DaemonPaths } from "./endpoint.js";
import { systemdUserUnitDirectory } from "./install-cli-helpers.js";
import { launchAgentLabel } from "./install-darwin.js";
import { nativeRun } from "./install-native-run.js";
import { unitReceiptFile } from "./install-receipt.js";
import { serviceRemovalJournal } from "./install-removal.js";
import { rollbackIntentFile, startupRecoveryReceiptLockFile } from "./startup-recovery.js";

/** The presence check's observe-mode reads of one round (install.ts, nativeDaemonPresence): it refuses on any entry at the
 *  removal journal or the native rollback intent, each a service change that has not finished; answers present when the receipt
 *  exists; and otherwise refuses while another live process holds the startup-recovery lock. The receipt is read before that
 *  lock, so a recovery that parks it after the receipt read still holds its lock when the lock is read. */
export function observedRecoveryOrReceipt(paths: Pick<DaemonPaths, "state">): "present" | undefined {
  if ([serviceRemovalJournal(paths), rollbackIntentFile(paths)].some(file => lstatSync(file, { throwIfNoEntry: false })))
    throw new CommandFailure("refused", "CONFLICT", "the daemon service is recovering an interrupted update; retry once startup recovery finishes");
  if (lstatSync(unitReceiptFile(paths), { throwIfNoEntry: false })) return "present";
  const recovery = inspectLock(startupRecoveryReceiptLockFile(paths));
  if (recovery.state === "active" && recovery.owner.pid !== process.pid) throw new CommandFailure("refused", "CONFLICT", "the daemon service is recovering an interrupted update; retry once startup recovery finishes");
  return undefined;
}

/** What the user manager says of `name` (install.ts, nativeDaemonPresence): absent for `not-found`, present for any other
 *  LoadState, and unavailable when the read fails or answers nothing. */
function managerLoadState(name: string): "absent" | "present" | "unavailable" {
  const observed = nativeRun("systemctl", ["--user", "show", "--no-pager", "--property=LoadState", "--value", name], daemonUserServiceEnv(), 3000);
  if (observed.status !== 0) return "unavailable";
  const load = observed.stdout.trim();
  if (load !== "not-found") return load ? "present" : "unavailable";
  return "absent";
}

/** Where this system keeps a service: the file install writes, and whether the user's service manager knows its name. */
interface ServiceSource { readonly file: () => string; readonly manager: () => "absent" | "present" | "unavailable" }

/** The service install sets up for `daemonHome`: a LaunchAgent on macOS, a systemd user unit on Linux. */
export function serviceSource(daemonHome: string | undefined): ServiceSource {
  if (process.platform === "darwin") {
    const label = launchAgentLabel(daemonHome);
    return {
      file: () => join(homedir(), "Library", "LaunchAgents", `${label}.plist`),
      manager: () => { const { state } = darwinLaunchdJob(label); return state === "loaded" ? "present" : state; },
    };
  }
  const name = daemonUnitName(daemonHome);
  return { file: () => join(systemdUserUnitDirectory(daemonUserServiceEnv()), name), manager: () => managerLoadState(name) };
}

/** nativeDaemonPresence's rounds (install.ts), for one service. `checkLocks` is install's assertNoServiceRepair, in observe
 *  mode when `observe` is set. Each round ends at the first source that finds something. */
export function presenceRounds(paths: Pick<DaemonPaths, "state">, source: ServiceSource, observe: boolean, checkLocks: () => void): "absent" | "present" | "unavailable" {
  let path: string | undefined;
  /** The service-repair lock, the recorded intents and the parked receipt, then (observing) the removal journal, the rollback
   *  intent, the receipt and the startup-recovery lock, then the unit file: a refusal, present, or undefined. */
  const local = (): "present" | undefined => {
    checkLocks();
    if (observe && observedRecoveryOrReceipt(paths)) return "present";
    path ??= source.file();
    try { lstatSync(path); return "present"; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return undefined;
  };
  /** One round. Observing, it asks the service manager first and reads `local` after; otherwise, under the caller's
   *  lock, `local` comes first, as before. The file's path is asked for once. What this order covers, and what it does not, is
   *  traced in desktop/test/update-no-service.predictions.md. */
  const round = (): "absent" | "present" | "unavailable" => {
    if (observe) path ??= source.file();
    else { const found = local(); if (found) return found; }
    const manager = source.manager();
    return manager !== "absent" ? manager : (observe ? local() : undefined) ?? "absent";
  };
  const first = round();
  // Without observe the caller holds the lifetime lock, so one round is the answer.
  if (first !== "absent" || !observe) return first;
  return round();
}
