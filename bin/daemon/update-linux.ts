import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, ftruncateSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openPrivateAppend, writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { acquireLock, homeCotalDir, readLocalRecordSource, readUpdateRecovery, UPDATE_DAY_MS, UPDATE_HOUR_MS } from "@cotal-ai/workspace";
import { daemonUserServiceEnv } from "./endpoint.js";

export const linuxUpdateReceipt = () => join(homeCotalDir(), "update-linux.json");
export const linuxUpdateTimeout = "Automatic update timed out";
export const linuxUpdateUnresolved = "Automatic update custody unresolved; activation is blocked. Run `cotal update --self` to recheck custody.";
const attemptPath = () => join(homeCotalDir(), "update-attempt.json");
const lockReceipt = () => acquireLock(`${linuxUpdateReceipt()}.lock`, { label: "the automatic update handoff", waitMs: 100 });
const cgroup = (pid: number) => /^0::(\/[^\n]+)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];
const boot = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const native = (tool: string, args: string[], env = daemonUserServiceEnv()) => execFileSync(tool, ["--user", tool === "busctl" ? "--no-pager" : "--no-ask-password", ...args], {
  env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
}).trim();
function hasRuntimeLimit(r: Receipt): boolean {
  const path = `/org/freedesktop/systemd1/unit/${unit(r).replace(/[-.]/g, c => `_${c.charCodeAt(0).toString(16)}`)}`;
  const value = /^t ([1-9]\d*)$/.exec(native("busctl", ["get-property", "org.freedesktop.systemd1", path, "org.freedesktop.systemd1.Service", "RuntimeMaxUSec"]));
  return value !== null && BigInt(value[1]!) <= BigInt(r.limitMs) * 1000n;
}

interface Receipt { id: string; boot: string; slice: string; version: string; failures: number; limitMs: number; restoreOnly: boolean; }
interface Attempt { version?: string; failures: number; result: string; next: number; deferred?: string; linuxInterrupted?: boolean; }
const unit = ({ id }: Receipt) => `cotal-update-${id}.service`;
const group = (r: Receipt) => `${r.slice}/${unit(r)}`;
const description = ({ id }: Receipt) => `Cotal automatic update ${id}`;

function receipt(): Receipt | undefined {
  const bytes = readLocalRecordSource(linuxUpdateReceipt(), 4096, true);
  if (!bytes) return;
  const r = JSON.parse(bytes.toString()) as Receipt;
  if (!r || !/^[a-f0-9]{32}$/.test(r.id) || !/^[a-f0-9-]{36}$/.test(r.boot) || !/^\/user\.slice\/user-\d+\.slice\/user@\d+\.service\/app\.slice$/.test(r.slice) ||
      typeof r.version !== "string" || !Number.isSafeInteger(r.failures) || r.failures < 0 || !Number.isSafeInteger(r.limitMs) || r.limitMs <= 0 || typeof r.restoreOnly !== "boolean") throw new Error(linuxUpdateUnresolved);
  return r;
}

function unitState(r: Receipt): Map<string, string> {
  const fields = "Id,Description,Transient,ActiveState,SubState,ControlGroup,Result,MainPID,KillMode,KillSignal,ExitType,Delegate,Restart";
  const show = native("systemctl", ["show", `--property=${fields}`, unit(r)]);
  const state = new Map(show.split("\n").map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  if (state.get("Id") !== unit(r) || state.get("Description") !== description(r) || state.get("Transient") !== "yes" ||
      state.get("KillMode") !== "control-group" || state.get("KillSignal") !== "9" || state.get("ExitType") !== "cgroup" ||
      state.get("Delegate") !== "no" || state.get("Restart") !== "no" || !["", group(r)].includes(state.get("ControlGroup") ?? "unknown") || !hasRuntimeLimit(r)) throw new Error(linuxUpdateUnresolved);
  return state;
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
  if (fields.get("MainPID") !== String(pid) || fields.get("ControlGroup") !== group(r) ||
      (process.env.COTAL_UPDATE_LINUX_RESTORE_ONLY === "1") !== r.restoreOnly) throw new Error(linuxUpdateUnresolved);
  return true;
}

/** Keep the unit loaded until its exact native result has been accounted for. */
export function startLinuxUpdate(node: string, entry: string, version: string, failures: number, restoreOnly: boolean, limitMs = 30 * 60_000): void {
  const uid = process.getuid!();
  const slice = `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice`;
  if (!cgroup(process.pid) || !existsSync(`/sys/fs/cgroup${slice}/cgroup.events`)) throw new Error("the updater time limit requires the systemd user manager and unified cgroup v2");
  const r = { id: randomBytes(16).toString("hex"), boot: boot(), slice, version, failures, limitMs, restoreOnly };
  const lock = lockReceipt();
  try { launchLinuxUpdate(r, node, entry); } finally { lock.release(); }
}

function launchLinuxUpdate(r: Receipt, node: string, entry: string): void {
  if (receipt()) throw new Error(linuxUpdateUnresolved);
  native("systemctl", ["show-environment"]);
  const systemd = native("systemctl", ["--version"]);
  if (Number(/^systemd (\d+)/.exec(systemd)?.[1] ?? 0) < 250) throw new Error("the updater time limit requires systemd 250 or newer (ExitType=cgroup)");
  const log = join(homeCotalDir(), "update-attempt.log");
  const fd = openPrivateAppend(log);
  try { ftruncateSync(fd, 0); } finally { closeSync(fd); }
  writeSecretFileCreateOnly(linuxUpdateReceipt(), `${JSON.stringify(r)}\n`);
  const env = { ...daemonUserServiceEnv(), COTAL_AUTO_UPDATE: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_UPDATE_LINUX_UNIT: r.id, COTAL_UPDATE_LINUX_RESTORE_ONLY: r.restoreOnly ? "1" : "0", COTAL_DAEMON_NATIVE_SERVICE: "0" };
  native("systemd-run", ["--quiet", `--unit=${unit(r)}`, `--description=${description(r)}`, "--slice=app.slice", "--remain-after-exit", "--service-type=exec",
    "-p", `RuntimeMaxSec=${r.limitMs}ms`, "-p", "ExitType=cgroup", "-p", "KillMode=control-group", "-p", "KillSignal=SIGKILL",
    "-p", `StandardOutput=append:${log.replaceAll("%", "%%")}`, "-p", "StandardError=inherit", "-p", "UMask=0077",
    ...Object.keys(env).filter(key => /^(HOME|PATH|LANG|LC_\w+|TMPDIR|XDG_\w+|DBUS_SESSION_BUS_ADDRESS|COTAL_\w+|npm_config_\w+|DO_NOT_TRACK|NO_COLOR|\w*_PROXY|NODE_EXTRA_CA_CERTS)$/.test(key)).map(key => `--setenv=${key}`),
    "--", ...[node, entry].map(value => value.replaceAll("$", "$$$$").replaceAll("%", "%%")), "update", "--self"], env);
}

/** Observe only this attempt. No PID or arbitrary unit named on disk is signalled. */
export function cleanLinuxUpdate(): "absent" | "pending" | "settled" {
  if (!receipt()) return "absent";
  const lock = lockReceipt();
  try { return settleLinuxUpdate(); } finally { lock.release(); }
}

function settleLinuxUpdate(): "absent" | "pending" | "settled" {
  const r = receipt();
  if (!r) return "absent";
  const sameBoot = r.boot === boot();
  const state = sameBoot ? unitState(r) : undefined;
  const terminal = !state || state.get("MainPID") === "0" && ["exited", "failed", "dead"].includes(state.get("SubState") ?? "");
  if (!terminal && state?.get("Result") !== "timeout") return "pending";
  const attempt = JSON.parse(readFileSync(attemptPath(), "utf8")) as Attempt;
  const result = state?.get("Result");
  const drained = terminal && (!sameBoot || groupEmpty(r));
  if (result === "timeout" || !sameBoot || result !== "success" && (!drained || !attempt.deferred && attempt.next !== Number.MAX_SAFE_INTEGER)) {
    const reason = result === "timeout" || attempt.result.startsWith(linuxUpdateTimeout)
      ? `${linuxUpdateTimeout}${drained ? "; updater stopped" : ""}` : "Automatic updater ended before completing";
    recordInterruption(r, reason, attempt);
  }
  if (!drained) throw new Error(linuxUpdateUnresolved);
  if (result === "success" && r.restoreOnly && !readUpdateRecovery()) {
    writeSecretFileAtomic(attemptPath(), `${JSON.stringify({ ...attempt, linuxInterrupted: undefined, next: Date.now() })}\n`);
  }
  // The empty unit no longer has authority; retire the fence before collecting it.
  rmSync(linuxUpdateReceipt());
  if (state) try { native("systemctl", [state.get("ActiveState") === "failed" ? "reset-failed" : "stop", unit(r)]); }
  catch { /* An empty transient unit can also disappear when its user manager exits. */ }
  return "settled";
}

function recordInterruption(r: Receipt, reason: string, attempt = JSON.parse(readFileSync(attemptPath(), "utf8")) as Attempt): void {
  const failures = Math.max(attempt.failures, (attempt.version === r.version ? r.failures : 0) + 1);
  if (attempt.result === reason && attempt.failures === failures) return;
  writeSecretFileAtomic(attemptPath(), `${JSON.stringify({ ...attempt, failures, deferred: undefined, linuxInterrupted: true, result: reason, next: Date.now() + (failures >= 2 ? UPDATE_DAY_MS : UPDATE_HOUR_MS) })}\n`);
}
