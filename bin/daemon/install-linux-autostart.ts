import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeSecretFile } from "@cotal-ai/core";
import { codeSpan, CommandFailure } from "@cotal-ai/workspace";
import { daemonUnitName, daemonUserServiceEnv, type DaemonPaths } from "./endpoint.js";
import { daemonCommandCopy } from "./guidance.js";
import { assertSystemdSourceDirectory, assertSystemdSourceFile, systemdUserUnitDirectory } from "./install-cli-helpers.js";
import { nativeRun } from "./install-native-run.js";
import { readReceipt, unitReceiptFile } from "./install-receipt.js";
import type { UnitReceipt } from "./install.js";

/** One bounded `loginctl` read or mutation for the invoking user. */
export function loginctl(args: readonly string[]): { status: number | null; stdout: string } {
  const result = spawnSync("loginctl", [...args, "--no-ask-password", "--no-pager"], { encoding: "utf8", timeout: 15_000, maxBuffer: 32 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.signal) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "loginctl did not answer; linger could not be established", { remedy: "make loginctl available on PATH and run from a logged-in session where it can reach systemd-logind, then retry" });
  return { status: result.status, stdout: typeof result.stdout === "string" ? result.stdout : "" };
}

export function lingerEnabled(user: string): boolean {
  return readLinger(user) === true;
}

export function readLinger(user: string): boolean | undefined {
  const read = loginctl(["show-user", user, "--property=Linger"]);
  if (read.status !== 0) return;
  const state = read.stdout.trim();
  if (state === "Linger=yes" || state === "Linger=no") return state === "Linger=yes";
}

/** The user whose manager this install targets, read from the environment and never from argv. */
export function invokingUser(): string {
  const user = process.env.USER || process.env.LOGNAME;
  if (!user || !/^[A-Za-z0-9._][A-Za-z0-9._-]{0,31}$/.test(user)) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "this session's USER and LOGNAME do not name the user whose systemd manager would run the daemon", { remedy: "run from a logged-in session of the user who will run the daemon (login sets USER and LOGNAME)" });
  return user;
}

export function enableLingerCommand(user: string): string {
  return `sudo loginctl enable-linger ${user}`;
}

function enableUnitCommand(unit: string): string {
  return `systemctl --user enable --now ${unit}`;
}

export function lingerRepair(user: string, unit: string): string {
  return `Ask an administrator to run ${codeSpan(enableLingerCommand(user))}, then run ${codeSpan(enableUnitCommand(unit))} yourself.`;
}

export function linuxAutostartUnverified(unit: string, user = '"$USER"'): string {
  return `The recorded service's autostart could not be verified. Check it with ${codeSpan(`loginctl show-user ${user} --property=Linger`)} and ${codeSpan(`systemctl --user is-enabled ${unit}`)}.`;
}

/** A receipt records ownership, not autostart. Null means the recorded service could not be checked. */
export function linuxAutostartWarning(paths: DaemonPaths, daemonHome?: string, setupUnit?: string): string | null | undefined {
  if (process.platform !== "linux") return;
  const receipt = readReceipt(paths);
  if (!receipt || (receipt.mechanism !== undefined && receipt.mechanism !== "systemd-user")) return setupUnit === undefined ? undefined : null;
  if (setupUnit !== undefined && receipt.unit !== setupUnit) return null;
  if (!existsSync(receipt.unitPath)) return null;
  try {
    assertLinuxRecordedUnit(paths, daemonHome, receipt);
    const user = invokingUser();
    const linger = readLinger(user);
    if (linger === undefined) return null;
    const result = nativeRun("systemctl", ["--user", "--no-ask-password", "--no-pager", "show", receipt.unit, "--property=UnitFileState", "--value"], daemonUserServiceEnv(), 5000);
    const state = result.status === 0 ? result.stdout.trim() : undefined;
    if (linger && state === "enabled") return;
    if (state === "disabled" || state === "enabled-runtime") {
      if (personStopped(paths)) {
        const lingerNote = linger ? "" : ` Linger is off, so it will not keep running after logout. Ask an administrator to run ${codeSpan(enableLingerCommand(user))}.`;
        return `The service is not enabled at boot and will not start automatically after a restart.${lingerNote} Run ${codeSpan(daemonCommandCopy("start", daemonHome))}.`;
      }
      return `The service is not enabled at boot and will not start automatically after a restart.${linger ? ` Run ${codeSpan(enableUnitCommand(receipt.unit))}.` : ` Linger is off, so it will not keep running after logout. ${lingerRepair(user, receipt.unit)}`}`;
    }
    if (!linger && state === "enabled") return `Linger is off, so the service will not keep running after logout or start at boot before you log in. Ask an administrator to run ${codeSpan(enableLingerCommand(user))}.`;
  } catch { /* A failed read does not prove autostart and must not change the command's outcome. */ }
  return null;
}

/** `stopping`: a person's stop needs the recorded file and not a folder that only they can change. */
export function assertLinuxRecordedUnit(paths: Pick<DaemonPaths, "state">, daemonHome: string | undefined, receipt: UnitReceipt, stopping = false): void {
  const unit = daemonUnitName(daemonHome);
  if (receipt.daemonHome !== daemonHome || receipt.unit !== unit || receipt.unitPath !== join(systemdUserUnitDirectory(daemonUserServiceEnv()), unit))
    throw new CommandFailure("refused", "CONFLICT", "the systemd receipt does not name this daemon home's unit in the user manager's unit directory; nothing was changed", {
      remedy: `inspect ${codeSpan(unitReceiptFile(paths))} and ${codeSpan(receipt.unitPath)}. If this receipt is stale, remove only ${codeSpan(unitReceiptFile(paths))} to forget it, then run ${codeSpan(daemonCommandCopy("install", daemonHome))}. For an owned installation, run ${codeSpan(daemonCommandCopy("uninstall", daemonHome))} before reinstalling`,
    });
  // A folder that others can change says nothing about the file, so it is refused in its own words, with what puts it right.
  if (!stopping) assertSystemdSourceDirectory(dirname(receipt.unitPath));
  try { assertSystemdSourceFile(receipt.unitPath, receipt.unitSha256); }
  catch { throw new CommandFailure("refused", "CONFLICT", `${receipt.unitPath} is not the unit this daemon installed; nothing was removed`); }
}

/** The person stopped the service. A disabled unit on its own is not this: a restart can disable one too. */
function personStopFile(paths: Pick<DaemonPaths, "state">): string {
  return join(paths.state, "service-stopped-by-you");
}

/** The marker counts as absent only when that was really read. A service the person may have stopped isn't started without them. */
export function personStopped(paths: Pick<DaemonPaths, "state">): boolean {
  try { return lstatSync(personStopFile(paths), { throwIfNoEntry: false }) !== undefined; }
  catch { return true; }
}

export function markPersonStop(paths: Pick<DaemonPaths, "state">): void {
  writeSecretFile(personStopFile(paths), "stopped\n");
}

export function clearPersonStop(paths: Pick<DaemonPaths, "state">): void {
  rmSync(personStopFile(paths), { force: true });
}
