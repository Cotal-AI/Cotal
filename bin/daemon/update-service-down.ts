import { realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { readLocalRecordSource } from "@cotal-ai/workspace";
import { daemonUserServiceEnv, type DaemonPaths } from "./endpoint.js";
import { missingLaunchAgentProgram } from "./install-darwin.js";
import { missingSystemdProgram } from "./install-linux-repair.js";
import { nativeRun } from "./install-native-run.js";
import { readReceipt } from "./install-receipt.js";
import { installedDaemon, installedDaemonIdentity, type NativeRun, type UnitReceipt } from "./install.js";
import { assertServiceRepairPair, readServiceRepair, sourceDigest } from "./service-repair.js";
import { hasUpdateDaemonLifetime } from "./update-lifetime.js";

/** What an updater from before this rule prints as the reason why it didn't start the service. The new version has said by then what became of the start. */
export const serviceDownReason = "the background service already didn't run before this update, so its start is reported above";

/** What the service manager shows. "down" needs proof that the last start or run failed and that nothing runs now. Everything that can't be read, was stopped
 *  cleanly or isn't turned on is "unknown". */
export type ServiceSeen = "down" | "process" | "unknown";

interface Look {
  /** No process belongs to the service. */
  readonly idle: boolean;
  /** It failed and isn't started again. */
  readonly failed?: boolean;
  /** It failed and waits for its next start. */
  readonly waits?: boolean;
  /** How often it was started again. */
  readonly starts: number;
}

/** Longer than a failing service on Linux needs from one start to the next, and than launchd waits before it starts a job again. */
const SYSTEMD_LOOKS_MS = 15_000, LAUNCHD_WAIT_MS = 11_000;

function systemdLook(receipt: UnitReceipt, run: NativeRun, env: NodeJS.ProcessEnv): Look | undefined {
  const fields = ["LoadState", "FragmentPath", "UnitFileState", "ActiveState", "SubState", "Result", "MainPID", "ControlPID", "NRestarts"];
  const read = run("systemctl", ["--user", "--no-ask-password", "--no-pager", "show", receipt.unit, ...fields.map(field => `--property=${field}`)], env, 5000);
  if (read.status !== 0) return undefined;
  const values = new Map(read.stdout.split("\n").filter(Boolean).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const));
  const [load, path, enabled, active, sub, result, main, control, starts] = fields.map(field => values.get(field));
  if (load !== "loaded" || path !== receipt.unitPath || enabled !== "enabled" || !result || ![main, control, starts].every(value => /^\d+$/.test(value ?? ""))) return undefined;
  const ended = result !== "success";
  return { idle: main === "0" && control === "0", starts: Number(starts), failed: ended && active === "failed" && sub === "failed", waits: ended && active === "activating" && sub!.startsWith("auto-restart") };
}

/** `launchctl print` is written for people. A line that isn't as expected proves nothing. */
export function launchdLook(print: string): Look | undefined {
  const starts = /^\truns = (\d+)\r?$/m.exec(print)?.[1], code = /^\tlast exit code = (-?\d+)(?:: [^\r\n]*)?\r?$/m.exec(print)?.[1];
  if (!/^\tstate = /m.test(print) || starts === undefined) return undefined;
  const failed = code !== undefined ? code !== "0" : /^\tlast terminating signal = (?:[^\r\n]+: )?[1-9]\d*\r?$/m.test(print);
  return { idle: !/^\tpid = /m.test(print), failed: failed && Number(starts) > 0, starts: Number(starts) };
}

/** Look until the service has failed for good, or has failed twice in a row. */
export async function seenOnSystemd(look: () => Look | undefined, repairing: boolean, limitMs = SYSTEMD_LOOKS_MS, everyMs = 250): Promise<ServiceSeen> {
  let waited: number | undefined;
  for (const end = Date.now() + limitMs; ;) {
    const seen = look();
    if (!seen) return "unknown";
    if (seen.idle) {
      if (repairing || seen.failed) return "down";
      if (!seen.waits) return "unknown";
      if (waited !== undefined && seen.starts > waited) return "down";
      waited ??= seen.starts;
    }
    if (Date.now() >= end) return seen.idle ? "unknown" : "process";
    await delay(everyMs);
  }
}

/** launchd starts a failed job again after ten seconds, so two looks further apart than that must both find it ended. */
export async function seenOnLaunchd(look: () => Look | undefined, repairing: boolean, waitMs = LAUNCHD_WAIT_MS): Promise<ServiceSeen> {
  const first = look();
  if (!first) return "unknown";
  if (first.idle && !repairing && !first.failed) return "unknown";
  await delay(waitMs);
  const second = look();
  if (!second) return "unknown";
  if (!second.idle) return "process";
  return first.idle && (repairing || second.failed) ? "down" : "unknown";
}

const entryOf = (argv: readonly string[]) => argv[argv.indexOf("daemon") - 1]!;
const sameFile = (one: string, other: string) => { try { return realpathSync(one) === realpathSync(other); } catch { return one === other; } };

/** Whether the recorded service starts this installation, with Cotal's own copy of Node or with the one it was set up with. A start line whose Node is gone
 *  is told by its entry, because the repair of such a service is this installation's too. */
function startsThis(paths: Pick<DaemonPaths, "state">, receipt: UnitReceipt, source: string, argv: readonly string[]): boolean {
  const named = installedDaemon(paths, undefined, argv, "observe");
  if (!named) return false;
  if (process.platform === "linux" ? missingSystemdProgram(source) : missingLaunchAgentProgram(receipt)) return sameFile(named.installedEntry, entryOf(argv));
  return installedDaemonIdentity(paths, undefined, argv, "observe").same;
}

/** What the recorded service of this installation does. When it is down, also the digest of the definition that this was read for. Only reads. */
export async function observeService(paths: Pick<DaemonPaths, "state">, daemonArgv: readonly string[] | (() => readonly string[]), run: NativeRun = nativeRun): Promise<{ readonly seen: ServiceSeen; readonly unitSha256?: string }> {
  const unknown = { seen: "unknown" } as const;
  try {
    const receipt = readReceipt(paths), source = recordedDefinition(paths);
    if (!receipt || source === undefined) return unknown;
    const argv = typeof daemonArgv === "function" ? daemonArgv() : daemonArgv;
    const repair = readServiceRepair(paths.state);
    if (repair) {
      assertServiceRepairPair(repair, receipt, source);
      if (entryOf(repair.argv) !== entryOf(argv)) return unknown;
    } else if (!startsThis(paths, receipt, source, argv)) return unknown;
    let seen: ServiceSeen;
    if (process.platform === "linux") {
      const env = daemonUserServiceEnv();
      seen = await seenOnSystemd(() => systemdLook(receipt, run, env), repair !== undefined);
    } else if (process.platform === "darwin") {
      const target = `gui/${process.getuid!()}/${receipt.unit}`;
      seen = await seenOnLaunchd(() => { const read = run("/bin/launchctl", ["print", target], undefined, 8000); return read.status === 0 ? launchdLook(read.stdout) : undefined; }, repair !== undefined);
    } else return unknown;
    if (hasUpdateDaemonLifetime()) return { seen: "process" };
    return seen === "down" ? { seen, unitSha256: sourceDigest(source) } : { seen };
  } catch { return unknown; }
}

/** The text of the recorded service definition, or undefined when it can't be read. */
export function recordedDefinition(paths: Pick<DaemonPaths, "state">): string | undefined {
  try { return readLocalRecordSource(readReceipt(paths)!.unitPath, 64 * 1024, true)?.toString("utf8"); }
  catch { return undefined; }
}
