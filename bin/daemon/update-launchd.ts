import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { assertSystemdSource, createSystemdSource } from "@cotal-ai/cli/service-systemd-files";
import { darwinLaunchdJob } from "@cotal-ai/seat";
import { homeCotalDir, logicalExecutionEntry, readLocalRecordSource, UPDATE_DAY_MS, UPDATE_HOUR_MS } from "@cotal-ai/workspace";
import { daemonStartedByOwnedService } from "./install.js";
import { daemonPaths } from "./endpoint.js";
import { processBirth } from "./lifetime.js";
import { xmlText } from "./install-darwin.js";
import { handoffDeadline, handoffExpired, UPDATE_HANDOFF_LIMIT_MS, UPDATE_HANDOFF_TIMEOUT, UPDATE_RETRY_SUFFIX, validHandoffLimit } from "./update-handoff-limit.js";
import { handoffAttemptResult } from "./update-handoff-attempt.js";

interface LaunchUpdate {
  label: string;
  source: string;
  sha256: string;
  argv: string[];
  failures: number;
  limitMs?: number;
  deadline?: number;
}
export interface LaunchUpdateResult { pid: number; start: string; done: boolean; pgid?: number; }
const receiptPath = () => join(homeCotalDir(), "update-launchd.json");
export const launchUpdateResultPath = () => join(homeCotalDir(), "update-launchd-result.json");
const run = (args: string[]) => execFileSync("/bin/launchctl", args, { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
const domain = () => {
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) throw new Error("automatic launchd updates require a signed-in non-root user");
  return `gui/${uid}`;
};

/** A separate non-restarting job, never a child in the daemon's native stop boundary. */
export function renderUpdateLaunchAgent(label: string, argv: string[], env: NodeJS.ProcessEnv): string {
  const str = (value: string) => `<string>${xmlText(value)}</string>`;
  const keys = ["PATH", "HOME", "COTAL_HOME", "XDG_CONFIG_HOME", "TMPDIR", "npm_config_prefix", "npm_config_registry", "DO_NOT_TRACK", "COTAL_TELEMETRY", "COTAL_SKIP_CONNECTOR_SEED"];
  const environment = keys.filter(key => env[key] !== undefined).map(key => `<key>${key}</key>${str(env[key]!)}`).join("");
  const text = ['<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict>',
    `<key>Label</key>${str(label)}`, `<key>ProgramArguments</key><array>${argv.map(str).join("")}</array>`,
    `<key>EnvironmentVariables</key><dict>${environment}</dict>`,
    "<key>RunAtLoad</key><true/>", "<key>KeepAlive</key><false/>", "<key>Umask</key><integer>63</integer>", "</dict></plist>", ""].join("\n");
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error("automatic update LaunchAgent exceeds its bounded source size");
  return text;
}

function receipt(): LaunchUpdate | undefined {
  const source = readLocalRecordSource(receiptPath(), 64 * 1024, true);
  if (!source) return undefined;
  const value = JSON.parse(source.toString("utf8")) as LaunchUpdate;
  if (!/^ai\.cotal\.update\.[a-f0-9]{32}$/.test(value.label) || value.source !== join(homeCotalDir(), `${value.label}.plist`) || !/^[a-f0-9]{64}$/.test(value.sha256) || !Array.isArray(value.argv) || value.argv.some(arg => typeof arg !== "string") || !Number.isInteger(value.failures) || value.failures < 0 || !validHandoffLimit(value.limitMs, value.deadline)) throw new Error("automatic update launchd receipt is invalid");
  assertSystemdSource(value.source, value.sha256, true);
  return value;
}

export function readLaunchUpdateResult(): LaunchUpdateResult | undefined {
  const source = readLocalRecordSource(launchUpdateResultPath(), 4096, true);
  if (!source) return undefined;
  const value = JSON.parse(source.toString("utf8")) as LaunchUpdateResult;
  if (!Number.isSafeInteger(value.pid) || value.pid <= 1 || typeof value.start !== "string" || !value.start || typeof value.done !== "boolean" ||
      value.pgid !== undefined && (!Number.isSafeInteger(value.pgid) || value.pgid <= 1)) throw new Error("automatic update launchd result is invalid");
  return value;
}

/** Only the documented legacy list columns are parsed, never the non-API print output. */
export function launchUpdatePid(list: string, label: string): number | undefined {
  const rows = list.trim().split(/\r?\n/);
  if (!/^PID\s+Status\s+Label$/.test(rows.shift() ?? "")) throw new Error("launchd job list has no documented column header");
  const matches = rows.filter(row => row.trim().split(/\s+/)[2] === label);
  if (!matches.length) return undefined;
  const match = /^(\d+|-)\s+(-?\d+)\s+(\S+)$/.exec(matches[0]!.trim());
  if (matches.length > 1 || !match || match[3] !== label) throw new Error("launchd updater PID observation is ambiguous");
  if (match[1] === "-") return 0;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("launchd updater PID is invalid");
  return pid;
}

/** Pure recovery decision shared by native observation and state regression cells. `expired` ends the wait for a
 *  live job or runner once its time limit has passed: the caller stops the job and counts the failure. */
export function launchUpdateDisposition(jobPid: number | undefined, runnerAlive: boolean, done: boolean, expired = false): "pending" | "failed" | "completed" {
  if ((jobPid !== undefined && jobPid > 0 || runnerAlive) && !expired) return "pending";
  return done ? "completed" : "failed";
}

/** The settlement's refusal of a failure count it cannot add to exactly. Callers tell it from any other throw by this class. */
export class LaunchUpdateBudgetRefusal extends Error {}

export function launchUpdateFailureCount(current: number, beforeHandoff: number): number {
  const counted = Number.isSafeInteger(current) && current >= 0 && Number.isSafeInteger(beforeHandoff) && beforeHandoff >= 0 ? Math.max(current, beforeHandoff + 1) : -1;
  if (!Number.isSafeInteger(counted) || counted < 0) throw new LaunchUpdateBudgetRefusal("automatic update failure budget is invalid");
  return counted;
}

function groupHasMembers(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Whether the runner's recorded process group may still have members. The group's id is the runner's
 *  own pid, and a pid is not given out while a group of that id exists, so a live process at that pid
 *  with a positively different start token proves the recorded group gone. A start token that cannot
 *  be read is unknown, and the group is then probed as before. */
function recordedGroupMayHaveMembers(result: LaunchUpdateResult & { pgid: number }): boolean {
  if (result.pgid === result.pid) {
    const birth = processBirth(result.pgid);
    if (birth !== undefined && birth !== result.start) return false;
  }
  return groupHasMembers(result.pgid);
}

/** Retire only the unchanged, stopped updater job. Unknown custody always throws and stays fenced. */
export function cleanLaunchUpdate(): "pending" | "failed" | "completed" | "absent" {
  const recorded = receipt();
  if (!recorded) {
    if (readLaunchUpdateResult()) throw new Error("automatic update result has no custody receipt");
    return "absent";
  }
  const result = readLaunchUpdateResult();
  const observed = darwinLaunchdJob(recorded.label);
  if (observed.state === "unavailable") throw new Error(`cannot inspect updater job: ${observed.reason}`);
  if (observed.state === "loaded" && (observed.job.label !== recorded.label || observed.job.program !== recorded.argv[0] || JSON.stringify(observed.job.programArguments) !== JSON.stringify(recorded.argv))) throw new Error("loaded updater job differs from its recorded source");
  const pid = launchUpdatePid(run(["list"]), recorded.label);
  if ((observed.state === "absent") !== (pid === undefined)) throw new Error("launchd updater observations disagree");
  // Past its deadline the job is stopped below and counted as a failure, whatever it is still doing.
  const expired = handoffExpired(recorded.deadline);
  // A runner counts as gone only on positive evidence: no such pid, or that pid now carries another
  // start token. A start token that cannot be read is unknown, and unknown is treated as present.
  const runnerPresent = (r: LaunchUpdateResult) => {
    const birth = processBirth(r.pid);
    if (birth !== undefined) return birth === r.start;
    try { process.kill(r.pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  };
  const disposition = launchUpdateDisposition(pid, result !== undefined && runnerPresent(result), result?.done === true, expired);
  if (disposition === "pending") return disposition;
  if (observed.state === "loaded") {
    assertSystemdSource(recorded.source, recorded.sha256, true);
    run(["bootout", `${domain()}/${recorded.label}`]);
    if (launchUpdatePid(run(["list"]), recorded.label) !== undefined || darwinLaunchdJob(recorded.label).state !== "absent") throw new Error("launchd updater removal is not yet confirmed");
  }
  // The result is read again now that launchd has been asked about the job. One that appeared or
  // changed in any field since the first read (another runner, or the same runner finishing or losing
  // its group) was not judged by this pass: custody stays, and the next pass judges it on its own
  // result. Nothing is retired or counted on a result read before it changed.
  const settled = readLaunchUpdateResult();
  const unchanged = settled?.pid === result?.pid && settled?.start === result?.start && settled?.done === result?.done && settled?.pgid === result?.pgid;
  if (!unchanged) throw new Error("updater runner is still present after native removal");
  if (settled && runnerPresent(settled)) throw new Error("updater runner is still present after native removal");
  // The updater and whatever it started in the job's process group must be gone too. The group is
  // only probed with signal 0, never signalled. A process that left the group is not seen here.
  if (settled?.pgid !== undefined && recordedGroupMayHaveMembers({ ...settled, pgid: settled.pgid })) throw new Error("updater runner is still present after native removal");
  if (disposition === "failed") {
    const attemptPath = join(homeCotalDir(), "update-attempt.json");
    const source = readLocalRecordSource(attemptPath, 64 * 1024, true);
    if (!source) throw new Error("automatic update attempt record is missing");
    const attempt = JSON.parse(source.toString("utf8"));
    // Both counts are checked before anything branches on them: an unsafe one is refused, and the receipt and the record stay.
    if (![attempt.failures, recorded.failures].every(value => Number.isSafeInteger(value) && value >= 0)) throw new LaunchUpdateBudgetRefusal("automatic update failure budget is invalid");
    // An updater that counted itself has recorded its own wait and result, and a repeated cleanup finds that count too: neither is rewritten.
    // Only a record that still reads as one is kept. Otherwise the stop is counted here from the receipt's prior count, with the wait the count earns.
    const counted = attempt.failures > recorded.failures && typeof attempt.result === "string" && Number.isFinite(attempt.next);
    if (!counted) {
      const failures = launchUpdateFailureCount(attempt.failures, recorded.failures);
      const result = expired ? UPDATE_HANDOFF_TIMEOUT : `launchd updater exited without confirming completion${UPDATE_RETRY_SUFFIX}`;
      writeSecretFileAtomic(attemptPath, `${JSON.stringify({ ...handoffAttemptResult(attempt, result, false), failures, next: Date.now() + (failures >= 2 ? UPDATE_DAY_MS : UPDATE_HOUR_MS) })}\n`);
    }
  }
  assertSystemdSource(recorded.source, recorded.sha256, true);
  rmSync(launchUpdateResultPath(), { force: true });
  rmSync(receiptPath());
  rmSync(recorded.source);
  return disposition;
}

/** A nonzero or uncertain bootstrap is never retried as a detached child. */
export function startLaunchUpdate(failures: number): void {
  if (process.platform !== "darwin") throw new Error("launchd update handoff requires macOS");
  if (daemonStartedByOwnedService(daemonPaths()).state !== "owned") throw new Error("automatic update does not own the recorded launchd daemon");
  if (cleanLaunchUpdate() === "pending") throw new Error("previous launchd updater still has native custody");
  const label = `ai.cotal.update.${randomBytes(16).toString("hex")}`;
  // The runner starts the updater at the installed entry, which a daemon loaded from a retained
  // generation names here: that generation's own bootstrap is not an installation.
  // Node.js gives the runner its real path, also where this service runs on Homebrew's fixed one, and the runner compares the two.
  const argv = [realpathSync.native(process.execPath), fileURLToPath(new URL("./update-launchd-runner.js", import.meta.url)), label, logicalExecutionEntry() ?? fileURLToPath(new URL("../cotal.js", import.meta.url))];
  const source = join(homeCotalDir(), `${label}.plist`);
  const text = renderUpdateLaunchAgent(label, argv, process.env);
  const sha256 = createHash("sha256").update(text).digest("hex");
  createSystemdSource(source, text, sha256, true);
  const limitMs = UPDATE_HANDOFF_LIMIT_MS;
  writeSecretFileAtomic(receiptPath(), `${JSON.stringify({ label, source, sha256, argv, failures, limitMs, deadline: handoffDeadline(limitMs) })}\n`);
  run(["bootstrap", domain(), source]);
}

/** The runner accepts only the freshly recorded launchd entry, not arbitrary command arguments. Returns the receipt it admitted. */
export function admitLaunchUpdate(label: string): { failures: number; limitMs?: number; deadline?: number } {
  const recorded = receipt();
  if (process.platform !== "darwin" || process.ppid !== 1 || !recorded || label !== recorded.label || JSON.stringify(process.argv) !== JSON.stringify(recorded.argv)) throw new Error("automatic update runner does not match its launchd receipt");
  if (readLaunchUpdateResult()) throw new Error("automatic update runner already started; refusing a second execution");
  const start = processBirth(process.pid);
  if (!start) throw new Error("automatic update runner birth is unavailable");
  // launchd starts the job as its own process group leader, so this records the job's group.
  writeSecretFileAtomic(launchUpdateResultPath(), `${JSON.stringify({ pid: process.pid, start, pgid: process.pid, done: false })}\n`);
  return { failures: recorded.failures, ...(recorded.limitMs !== undefined ? { limitMs: recorded.limitMs, deadline: recorded.deadline } : {}) };
}
