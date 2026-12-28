import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, ftruncateSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openPrivateAppend, writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { acquireLock, CommandFailure, homeCotalDir, readLocalRecordSource, readUpdateRecoveryState, UPDATE_DAY_MS, UPDATE_HOUR_MS, updaterEndedBeforeCompleting } from "@cotal-ai/workspace";
import { daemonUserServiceEnv } from "./endpoint.js";
import { retireSystemdEnvironment, systemdEnvironmentProperties } from "./systemd-environment.js";

export const linuxUpdateReceipt = () => join(homeCotalDir(), "update-linux.json");
export const linuxUpdateTimeout = "Automatic update timed out";
export const linuxUpdateUnresolved = "Automatic update custody unresolved; activation is blocked. Run `cotal update --self` to recheck custody.";
const attemptPath = () => join(homeCotalDir(), "update-attempt.json");
const environmentFolder = () => join(homeCotalDir(), "update-linux-environment");
const maxNativeStopMs = 90_000;
// Cover the stop budget and the surrounding native queries and receipt cleanup.
const manualReceiptWaitMs = maxNativeStopMs + 5 * 8000 + 3000;
const lockReceipt = (waitMs = 100) => acquireLock(`${linuxUpdateReceipt()}.lock`, {
  label: "the automatic update handoff", waitMs,
  onTimeout: () => new CommandFailure("refused", "LIFECYCLE_BLOCKED", "The background service is still checking automatic updater custody. Wait for it to finish, then run `cotal update --self`."),
});
const cgroup = (pid: number) => /^0::(\/[^\n]+)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];
const BOOT_ID = /^(?!0{8}-0{4}-0{4}-0{4}-0{12}$)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const boot = () => {
  let id: string;
  try { id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { throw new Error(linuxUpdateUnresolved); }
  if (!BOOT_ID.test(id)) throw new Error(linuxUpdateUnresolved);
  return id;
};
const native = (tool: string, args: string[], env = daemonUserServiceEnv(), timeout = 8000) => execFileSync(tool, ["--user", tool === "busctl" ? "--no-pager" : "--no-ask-password", ...args], {
  env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
}).trim();
/** Only the exit status of `show-environment` matters, so its output is discarded and a large user environment cannot fail it. */
function assertUserManagerAnswers(): void {
  execFileSync("systemctl", ["--user", "--no-ask-password", "show-environment"], {
    env: daemonUserServiceEnv(), stdio: ["ignore", "ignore", "pipe"], timeout: 8000, killSignal: "SIGKILL",
  });
}
function serviceTime(r: Receipt, property: "RuntimeMaxUSec" | "TimeoutStopUSec"): bigint | undefined {
  const path = `/org/freedesktop/systemd1/unit/${unit(r).replace(/[-.]/g, c => `_${c.charCodeAt(0).toString(16)}`)}`;
  const value = /^t ([1-9]\d*)$/.exec(native("busctl", ["get-property", "org.freedesktop.systemd1", path, "org.freedesktop.systemd1.Service", property]));
  return value ? BigInt(value[1]!) : undefined;
}

function hasRuntimeLimit(r: Receipt): boolean {
  const limit = serviceTime(r, "RuntimeMaxUSec");
  return limit !== undefined && limit <= BigInt(r.limitMs) * 1000n;
}

interface Receipt { id: string; boot: string; slice: string; version: string; failures: number; limitMs: number; restoreOnly: boolean; deadline?: number; }
interface Attempt { version?: string; failures: number; result: string; next: number; deferred?: string; linuxInterrupted?: boolean; }
const unit = ({ id }: Receipt) => `cotal-update-${id}.service`;
const group = (r: Receipt) => `${r.slice}/${unit(r)}`;
const description = ({ id }: Receipt) => `Cotal automatic update ${id}`;

function receipt(): Receipt | undefined {
  const bytes = readLocalRecordSource(linuxUpdateReceipt(), 4096, true);
  if (!bytes) return;
  const r = JSON.parse(bytes.toString()) as Receipt;
  if (!r || typeof r.id !== "string" || typeof r.boot !== "string" || typeof r.slice !== "string" || !/^[a-f0-9]{32}$/.test(r.id) || !BOOT_ID.test(r.boot) || !/^\/user\.slice\/user-\d+\.slice\/user@\d+\.service\/app\.slice$/.test(r.slice) ||
      typeof r.version !== "string" || !Number.isSafeInteger(r.failures) || r.failures < 0 || !Number.isSafeInteger(r.limitMs) || r.limitMs <= 0 || typeof r.restoreOnly !== "boolean" ||
      r.deadline !== undefined && !Number.isFinite(r.deadline)) throw new Error(linuxUpdateUnresolved);
  return r;
}

function unitState(r: Receipt, timeout?: number): Map<string, string> | undefined {
  const fields = "Id,LoadState,Description,Transient,ActiveState,SubState,ControlGroup,Result,MainPID,KillMode,KillSignal,Delegate,Restart,Job";
  let show: string;
  try { show = native("systemctl", ["show", `--property=${fields}`, unit(r)], undefined, timeout); }
  catch (error) {
    const failure = error as { status?: number; stdout?: string };
    if (failure.status !== 4 || !failure.stdout) throw custodyFailure(r, "systemd user manager could not be queried", false);
    show = failure.stdout;
  }
  const state = new Map(show.trim().split("\n").map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  if (state.get("Id") === unit(r) && state.get("LoadState") === "not-found" && state.get("ActiveState") === "inactive" && state.get("SubState") === "dead") return;
  return state;
}

function matchesReceipt(r: Receipt, state: Map<string, string>): boolean {
  return state.get("LoadState") === "loaded" && identifiesUnit(r, state) &&
    state.get("KillMode") === "control-group" && state.get("KillSignal") === "9" && state.get("Delegate") === "no" &&
      state.get("Restart") === "no" && ["", group(r)].includes(state.get("ControlGroup") ?? "unknown") && hasRuntimeLimit(r);
}

const identifiesUnit = (r: Receipt, state: Map<string, string>) =>
  state.get("Id") === unit(r) && state.get("Description") === description(r) && state.get("Transient") === "yes";

function custodyFailure(r: Receipt, state: string, canStop: boolean): CommandFailure {
  const step = canStop ? `Stop your updater unit with \`systemctl --user stop ${unit(r)}\`` :
    state.includes("could not be queried") ? "Restore access to the systemd user manager from a login session for this account" : "Restore the expected updater unit or cgroup evidence in the systemd user manager";
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `Automatic update custody unresolved for ${unit(r)} (${state}); activation is blocked. ${step}, then run \`cotal update --self\`.`);
}

function drainExitedUnit(r: Receipt, state: Map<string, string> | undefined): boolean {
  if (groupEmpty(r)) return true;
  // RemainAfterExit retains the result and can retain descendants on systemd with main exit semantics.
  if (state?.get("ActiveState") !== "active" || state.get("SubState") !== "exited") return false;
  return stopExitedUnit(r);
}

/** A stop acknowledgement can race with unit garbage collection. Require terminal kernel evidence. */
function stopExitedUnit(r: Receipt): boolean {
  let stopTime: bigint | undefined;
  try { stopTime = serviceTime(r, "TimeoutStopUSec"); } catch { /* The unit may have disappeared. */ }
  const start = performance.now();
  // Current units request five seconds. Cap unknown, altered, or legacy settings at the standard budget.
  const stopBudget = Number(stopTime !== undefined && stopTime <= BigInt(maxNativeStopMs) * 1000n ? stopTime / 1000n : BigInt(maxNativeStopMs));
  const finalDeadline = start + stopBudget + 3000;
  let quietDeadline = start + 3000, previous = "";
  try { native("systemctl", ["stop", "--no-block", unit(r)], undefined, 3000); }
  catch { /* The job may have been accepted or the unit may already have disappeared. */ }
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const remaining = Math.min(8000, Math.ceil(finalDeadline - performance.now()));
    if (remaining <= 0) return false;
    const observed = unitState(r, remaining);
    if ((!observed || identifiesUnit(r, observed) && observed.get("MainPID") === "0" &&
        ["inactive", "failed"].includes(observed.get("ActiveState") ?? "")) && groupEmpty(r)) return true;
    if (observed && !identifiesUnit(r, observed)) return false;
    const job = observed?.get("Job") ?? "";
    const status = `${observed?.get("ActiveState")}/${observed?.get("SubState")}/${job}`;
    const now = performance.now();
    if (status !== previous || observed?.get("ActiveState") === "deactivating" || /^[1-9]\d*\b/.test(job)) quietDeadline = now + 3000;
    else if (now >= quietDeadline) return false;
    previous = status;
    Atomics.wait(wait, 0, 0, Math.min(50, Math.max(0, finalDeadline - now)));
  }
}

function groupEmpty(r: Receipt): boolean {
  const path = `/sys/fs/cgroup${group(r)}`;
  try { return /^populated 0$/m.test(readFileSync(join(path, "cgroup.events"), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(path, { throwIfNoEntry: false }) && lstatSync(`/sys/fs/cgroup${r.slice}/cgroup.events`).isFile()) return true;
    throw error;
  }
}

/** Only a process in the exact transient unit may bypass the update fence. */
export function boundedLinuxUpdater(pid = process.pid): boolean {
  if (process.platform !== "linux" || process.env.COTAL_AUTO_UPDATE !== "1" || !process.env.COTAL_UPDATE_LINUX_UNIT) return false;
  const r = receipt();
  if (!r || r.id !== process.env.COTAL_UPDATE_LINUX_UNIT || r.boot !== boot() || cgroup(process.pid) !== group(r) || cgroup(pid) !== group(r)) throw new Error(linuxUpdateUnresolved);
  const fields = unitState(r);
  if (!fields || !matchesReceipt(r, fields) || fields.get("MainPID") !== String(pid) || fields.get("ControlGroup") !== group(r) ||
      (process.env.COTAL_UPDATE_LINUX_RESTORE_ONLY === "1") !== r.restoreOnly) throw new Error(linuxUpdateUnresolved);
  return true;
}

/** Keep the unit loaded until its exact native result has been accounted for. */
export function startLinuxUpdate(node: string, entry: string, version: string, failures: number, restoreOnly: boolean, limitMs = 30 * 60_000): void {
  const uid = process.getuid!();
  const slice = `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice`;
  if (!cgroup(process.pid) || !existsSync(`/sys/fs/cgroup${slice}/cgroup.events`)) throw new Error("automatic updates require a systemd user manager with unified cgroup v2. Enable unified cgroup v2 and start the user manager, or run `cotal update --self` manually");
  const r = { id: randomBytes(16).toString("hex"), boot: boot(), slice, version, failures, limitMs, restoreOnly, deadline: Date.now() + limitMs + 8000 };
  const lock = lockReceipt();
  try { launchLinuxUpdate(r, node, entry); } finally { lock.release(); }
}

function launchLinuxUpdate(r: Receipt, node: string, entry: string): void {
  if (receipt()) throw new Error(linuxUpdateUnresolved);
  assertUserManagerAnswers();
  const log = join(homeCotalDir(), "update-attempt.log");
  const fd = openPrivateAppend(log);
  try { ftruncateSync(fd, 0); } finally { closeSync(fd); }
  writeSecretFileCreateOnly(linuxUpdateReceipt(), `${JSON.stringify(r)}\n`);
  const env = { ...daemonUserServiceEnv(), COTAL_AUTO_UPDATE: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_UPDATE_LINUX_UNIT: r.id, COTAL_UPDATE_LINUX_RESTORE_ONLY: r.restoreOnly ? "1" : "0", COTAL_DAEMON_NATIVE_SERVICE: "0" };
  const variables = Object.fromEntries(Object.entries(env).filter(([key]) => /^(HOME|PATH|LANG|LC_\w+|TMPDIR|XDG_\w+|DBUS_SESSION_BUS_ADDRESS|COTAL_\w+|npm_config_\w+|DO_NOT_TRACK|NO_COLOR|\w*_PROXY|NODE_EXTRA_CA_CERTS)$/.test(key)));
  let environment: string[];
  try { environment = systemdEnvironmentProperties(environmentFolder(), unit(r), variables); }
  catch (error) {
    retireSystemdEnvironment(environmentFolder(), unit(r));
    rmSync(linuxUpdateReceipt());
    throw error;
  }
  native("systemd-run", ["--quiet", `--unit=${unit(r)}`, `--description=${description(r)}`, "--slice=app.slice", "--remain-after-exit", "--service-type=exec",
    "-p", `RuntimeMaxSec=${r.limitMs}ms`, "-p", "TimeoutStartSec=8s", "-p", "TimeoutStopSec=5s", "-p", "KillMode=control-group", "-p", "KillSignal=SIGKILL",
    "-p", `StandardOutput=file:${log.replaceAll("%", "%%")}`, "-p", "StandardError=inherit", "-p", "UMask=0077",
    ...environment.flatMap(property => ["-p", property]),
    "--", ...[node, entry].map(value => value.replaceAll("$", "$$$$").replaceAll("%", "%%")), "update", "--self"]);
}

/** Observe only this attempt. No PID or arbitrary unit named on disk is signalled. */
export function cleanLinuxUpdate(waitMs?: number): "absent" | "pending" | "settled" {
  if (!receipt()) return "absent";
  const lock = lockReceipt(waitMs);
  try { return settleLinuxUpdate(); } finally { lock.release(); }
}

export function recheckLinuxUpdate(): void {
  if (cleanLinuxUpdate(manualReceiptWaitMs) !== "pending") return;
  const r = receipt();
  if (!r) return;
  const deadline = r.deadline === undefined ? `within ${Math.ceil(r.limitMs / 60_000)} minutes of its start` : `by ${new Date(r.deadline).toISOString()}`;
  throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `An automatic update is in progress in ${unit(r)}. Wait for it to finish. Its runtime limit stops it ${deadline}.`);
}

function settleLinuxUpdate(): "absent" | "pending" | "settled" {
  const r = receipt();
  if (!r) return "absent";
  const sameBoot = r.boot === boot();
  const state = sameBoot ? unitState(r) : undefined;
  const stateName = state ? `${state.get("ActiveState")}/${state.get("SubState")}` : "not loaded";
  const terminal = !state || state.get("MainPID") === "0" && ["exited", "failed", "dead"].includes(state.get("SubState") ?? "");
  let trustedResult = false;
  if (state) {
    try { trustedResult = matchesReceipt(r, state); }
    catch { /* An unreadable runtime limit cannot authenticate the native outcome. */ }
    if (!trustedResult) {
      let stopped = false;
      try { stopped = stoppedChangedUnit(r, state, terminal); }
      catch { /* Missing cgroup evidence cannot prove the altered unit stopped. */ }
      if (!stopped) throw custodyFailure(r, `${stateName}; properties differ from the receipt`, identifiesUnit(r, state));
    }
  }
  if (!terminal && state?.get("Result") !== "timeout" && (r.deadline === undefined || Date.now() <= r.deadline)) return "pending";
  const attempt = settledAttempt(r, sameBoot);
  const result = trustedResult ? state?.get("Result") : undefined;
  if (!terminal && result !== "timeout") throw custodyFailure(r, `${stateName}; the updater is still present past its runtime limit`, true);
  let drained: boolean;
  try { drained = terminal && (!sameBoot || drainExitedUnit(r, state)); }
  catch { throw custodyFailure(r, `${stateName}; updater cgroup could not be inspected`, !!state); }
  // An updater that stopped before replacement and counted itself needs no interruption: no recovery journal is open to fence.
  const counted = attempt.version === r.version && attempt.failures > r.failures && readUpdateRecoveryState().kind === "none";
  if (result === "timeout" || !trustedResult || result !== "success" && (!drained || !attempt.deferred && attempt.next !== Number.MAX_SAFE_INTEGER && !counted && !killedBeforeWriting(r, attempt, result))) {
    const reason = result === "timeout" || attempt.result.startsWith(linuxUpdateTimeout)
      ? `${linuxUpdateTimeout}${drained ? "; updater stopped" : ""}` : updaterEndedBeforeCompleting;
    recordInterruption(r, reason, attempt);
  }
  if (!drained) throw custodyFailure(r, `${stateName}; the updater cgroup is not empty`, !!state);
  retireSystemdEnvironment(environmentFolder(), unit(r));
  if (result === "success" && r.restoreOnly && readUpdateRecoveryState().kind === "none") {
    writeSecretFileAtomic(attemptPath(), `${JSON.stringify({ ...attempt, linuxInterrupted: undefined, next: Date.now() })}\n`);
  }
  // The empty unit has lost its authority; retire the fence before collecting it.
  rmSync(linuxUpdateReceipt());
  if (state) try { native("systemctl", [state.get("ActiveState") === "failed" ? "reset-failed" : "stop", unit(r)]); }
  catch { /* An empty transient unit can also disappear when its user manager exits. */ }
  return "settled";
}

/** An updater ended by a signal or by the kernel's memory kill while the record is still the scheduler's and no replacement began: the record has this
 *  receipt's version and count and no deferral, and no recovery journal was written. Nothing is left to fence, and the end is not a failed attempt. */
function killedBeforeWriting(r: Receipt, attempt: Attempt, result: string | undefined): boolean {
  return (result === "signal" || result === "oom-kill") && attempt.version === r.version && attempt.failures === r.failures && !attempt.deferred && readUpdateRecoveryState().kind === "none";
}

/** A stopped owned unit can have changed runtime policy, but it cannot run update work. */
function stoppedChangedUnit(r: Receipt, state: Map<string, string>, terminal: boolean): boolean {
  return terminal && identifiesUnit(r, state) && ["inactive", "failed"].includes(state.get("ActiveState") ?? "") &&
    ["", group(r)].includes(state.get("ControlGroup") ?? "unknown") && groupEmpty(r);
}

/** The attempt record, read as a private bounded regular file without following a link. Only the reader's absent result
 *  (no source bytes) beside a receipt from an earlier boot gives a base that carries the receipt's version, so the
 *  interruption is counted from the receipt's own failures. A present value must be an object with a safe failure count,
 *  a string result and a finite next time. A link, an unreadable or malformed record, or an absence on the same boot is
 *  unresolved. */
function settledAttempt(r: Receipt, sameBoot: boolean): Attempt {
  let bytes: Buffer | undefined, value: unknown;
  try {
    bytes = readLocalRecordSource(attemptPath(), 64 * 1024, true);
    if (bytes) value = JSON.parse(bytes.toString());
  } catch { throw new Error(linuxUpdateUnresolved); }
  if (!bytes) {
    if (sameBoot) throw new Error(linuxUpdateUnresolved);
    return { version: r.version, failures: 0, result: "", next: 0 };
  }
  const attempt = value as Attempt | null;
  if (!attempt || typeof attempt !== "object" || !Number.isSafeInteger(attempt.failures) || attempt.failures < 0 || typeof attempt.result !== "string" || !Number.isFinite(attempt.next)) throw new Error(linuxUpdateUnresolved);
  return attempt;
}

function recordInterruption(r: Receipt, reason: string, attempt: Attempt): void {
  if (!Number.isSafeInteger(r.failures + 1)) throw new Error(linuxUpdateUnresolved);
  const failures = Math.max(attempt.failures, (attempt.version === r.version ? r.failures : 0) + 1);
  if (attempt.result === reason && attempt.failures === failures) return;
  writeSecretFileAtomic(attemptPath(), `${JSON.stringify({ ...attempt, checkRefusal: undefined, failures, deferred: undefined, linuxInterrupted: true, result: reason, next: Date.now() + (failures >= 2 ? UPDATE_DAY_MS : UPDATE_HOUR_MS) })}\n`);
}
