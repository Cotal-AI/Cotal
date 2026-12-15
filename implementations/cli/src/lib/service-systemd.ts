import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { assertRecordIdentity, CommandFailure, protectedLocalDirectory } from "@cotal-ai/workspace";
import { observeServiceProcess, type ServiceInstance } from "./service-instances.js";
import type { serviceSupervisorProjection } from "./service-supervision.js";

type RecordedSupervisor = ReturnType<typeof serviceSupervisorProjection>;
const properties = ["Id", "LoadState", "ActiveState", "SubState", "UnitFileState", "MainPID", "InvocationID", "FragmentPath", "NeedDaemonReload", "DropInPaths"] as const;
const executionProperties = ["ExecMainPID", "ExecMainCode", "ExecMainStatus"] as const;
type MainExit = { pid?: number; exit?: ServiceInstance["exit"] };

/** The unit names this CLI writes and may therefore act on: a per-space service instance's
 *  digest-named unit, and the machine daemon's own unit (`cotal-daemon.service`, or
 *  `cotal-daemon-<16 hex of its daemon home>.service`). Anything else is never passed to
 *  systemctl, so a name can only ever select a unit this CLI published. */
export function isOwnedUnitName(unit: string): boolean {
  return /^cotal-[0-9a-f]{64}\.service$/.test(unit) || /^cotal-daemon(?:-[0-9a-f]{16})?\.service$/.test(unit);
}

/** Decode systemctl's shell_maybe_quote(..., SHELL_ESCAPE_POSIX), never shell evaluation. */
function systemdDirectoryValue(value: string): string {
  if (!value.startsWith("$'")) return value;
  const invalid = () => new CommandFailure("refused", "SCHEMA_INVALID", "the user manager returned an invalid quoted directory; no directory was selected");
  if (!value.endsWith("'")) throw invalid();
  const bytes: Buffer[] = [];
  const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"' };
  const body = value.slice(2, -1);
  for (let i = 0; i < body.length;) {
    if (body[i] === "'") throw invalid();
    if (body[i] !== "\\") {
      const end = body.indexOf("\\", i);
      const text = body.slice(i, end < 0 ? undefined : end);
      if (text.includes("'")) throw invalid();
      bytes.push(Buffer.from(text));
      i += text.length;
      continue;
    }
    const escaped = body[++i];
    if (escaped !== undefined && Object.hasOwn(escapes, escaped)) {
      bytes.push(Buffer.from(escapes[escaped]!));
      i++;
    } else {
      const octal = body.slice(i, i + 3);
      if (!/^[0-3][0-7]{2}$/.test(octal)) throw invalid();
      bytes.push(Buffer.from([Number.parseInt(octal, 8)]));
      i += 3;
    }
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes)); }
  catch { throw invalid(); }
}

/** The user manager's own config directory, never this CLI shell's XDG override. A missing
 *  bus or malformed environment is a refusal, not permission to guess a home path. */
export function systemdUserUnitDirectory(env?: NodeJS.ProcessEnv): string {
  if (process.platform !== "linux") throw new CommandFailure("refused", "UNSUPPORTED", "this native unit directory read requires a Linux systemd user manager");
  const result = spawnSync("systemctl", ["--user", "show-environment"], { env, encoding: "utf8", timeout: 2000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.signal || result.status !== 0 || typeof result.stdout !== "string") throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the systemd user manager did not answer `systemctl --user show-environment`; no unit directory was guessed", { remedy: "run from a logged-in session whose XDG_RUNTIME_DIR is the user manager's runtime directory (systemd-logind sets it), where `systemctl --user show-environment` answers" });
  const paths = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const index = line.indexOf("=");
    if (index < 1) throw new CommandFailure("refused", "SCHEMA_INVALID", "the user manager returned an invalid environment line; no directory was selected");
    const name = line.slice(0, index);
    if (name !== "HOME" && name !== "XDG_CONFIG_HOME") continue;
    if (paths.has(name)) throw new CommandFailure("refused", "SCHEMA_INVALID", "the user manager returned duplicate directory variables; no directory was selected");
    paths.set(name, systemdDirectoryValue(line.slice(index + 1)));
  }
  const xdg = paths.get("XDG_CONFIG_HOME"), home = paths.get("HOME");
  const config = xdg === undefined || xdg === "" ? home && join(home, ".config") : xdg;
  if (!config || !isAbsolute(config) || config.length > 4096 || /[\u0000-\u001f\u007f]/u.test(config)) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the user manager did not identify a bounded absolute config directory; no shell HOME or relative XDG path was substituted");
  return join(config, "systemd", "user");
}

/** An exact recorded user-unit read. Never discovers a unit by process name/cwd, reads its
 *  environment, invokes a unit action/reload, or interprets output as an action recipe. */
export function observeRecordedSupervisor(instance: ServiceInstance, recorded: Pick<RecordedSupervisor, "mechanism" | "fileObservation" | "unit" | "unitPath">, mainExit?: MainExit) {
  const observedAt = new Date().toISOString();
  const unavailable = (reason: string) => ({ state: "unavailable" as const, observedAt, reason, unit: recorded.unit, activeState: null, subState: null, loadState: null, unitFileState: null, mainPid: null, invocationId: null, mainProcessAttribution: "not-checked" as const, daemonReloadRequired: null, dropInsReported: null, readiness: "not-checked" as const });
  if (recorded.mechanism === "none-recorded") return unavailable("no supervisor is recorded; external OS supervision was not discovered");
  if (recorded.mechanism !== "systemd-user" || process.platform !== "linux") return unavailable("the recorded supervisor has no supported native status reader on this platform");
  if (recorded.fileObservation !== "matches-recorded-bytes" || !recorded.unit || !recorded.unitPath) return unavailable("the recorded unit file is missing, modified, unreadable or belongs to another host");
  const requested: readonly string[] = mainExit ? [...properties, ...executionProperties] : properties;
  const result = spawnSync("systemctl", ["--user", "show", recorded.unit, ...requested.map((name) => `--property=${name}`), "--all", "--no-pager", "--no-ask-password"], { encoding: "utf8", timeout: 1500, maxBuffer: 32 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.status !== 0 || result.signal) return unavailable("the native user-manager status read did not return a complete result; no native diagnostic body was copied");
  const values = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const index = line.indexOf("=");
    if (index < 1) return unavailable("the native user-manager status has an invalid property record");
    const name = line.slice(0, index), value = line.slice(index + 1);
    if (!requested.includes(name) || values.has(name) || /[\u0000-\u001f\u007f]/u.test(value)) return unavailable("the native user-manager status has unexpected or duplicated properties");
    values.set(name, value);
  }
  if (values.size !== requested.length || values.get("Id") !== recorded.unit) return unavailable("the native user-manager did not identify the complete exact recorded unit");
  const mainPid = values.get("MainPID")!;
  if (!/^(?:0|[1-9][0-9]*)$/.test(mainPid) || !Number.isSafeInteger(Number(mainPid)) || Number(mainPid) > 2_147_483_647 || !/^(?:[0-9a-f]{32})?$/.test(values.get("InvocationID")!) || !["yes", "no"].includes(values.get("NeedDaemonReload")!)) return unavailable("the native user-manager returned invalid process/invocation coordinates");
  for (const name of ["LoadState", "ActiveState", "SubState", "UnitFileState"] as const) if (!/^[A-Za-z0-9_-]{1,80}$/.test(values.get(name)!)) return unavailable("the native user-manager returned an unsupported state label");
  try {
    if (realpathSync.native(values.get("FragmentPath")!) !== realpathSync.native(recorded.unitPath)) return unavailable("the native user-manager loaded a different unit fragment than the recorded file");
  } catch { return unavailable("the native user-manager did not establish the same physical recorded unit fragment"); }
  let mainProcessAttribution: "service-process" | "launcher" | "different-or-unattributed" | "not-reported" = Number(mainPid) === 0 ? "not-reported" : "different-or-unattributed";
  if (instance.process?.pid === Number(mainPid) && assertRecordIdentity(instance.process).kind === "match") mainProcessAttribution = "service-process";
  else if (instance.launcher.pid === Number(mainPid) && assertRecordIdentity(instance.launcher).kind === "match") mainProcessAttribution = "launcher";
  if (mainExit) {
    const pidText = values.get("ExecMainPID")!, statusText = values.get("ExecMainStatus")!;
    const pid = Number(pidText), status = Number(statusText);
    const code = values.get("ExecMainCode");
    if (/^[1-9][0-9]{0,9}$/.test(pidText) && pid <= 2_147_483_647 && /^(?:0|[1-9][0-9]{0,2})$/.test(statusText) && status <= 255) {
      const signal = code === "2" || code === "3" ? Object.entries(osConstants.signals).find(([, number]) => number === status)?.[0] : undefined;
      mainExit.pid = pid;
      if (code === "1" || signal) mainExit.exit = { code: code === "1" ? status : null, signal: signal ?? null };
    }
  }
  return { state: "observed" as const, observedAt, reason: null, unit: recorded.unit, activeState: values.get("ActiveState")!, subState: values.get("SubState")!, loadState: values.get("LoadState")!, unitFileState: values.get("UnitFileState")!, mainPid: Number(mainPid) || null, invocationId: values.get("InvocationID") || null, mainProcessAttribution, daemonReloadRequired: values.get("NeedDaemonReload") === "yes", dropInsReported: Boolean(values.get("DropInPaths")), readiness: "not-checked" as const };
}

/** One bounded user-manager mutation. A nonzero/timeout is unknown because native effects may
 *  have landed. Never copy systemctl output or retry the command after an uncertain result. */
export function submitSystemdUnitRegistration(step: "reload" | "enable" | "disable", unit: string, env?: NodeJS.ProcessEnv): void {
  if (process.platform !== "linux" || !isOwnedUnitName(unit)) throw new CommandFailure("refused", "USAGE_INVALID", "the native install step needs an exact owned service-unit name");
  const argv = ["--user", "--no-ask-password", "--no-pager", ...(step === "reload" ? ["daemon-reload"] : [step, unit])];
  const result = spawnSync("systemctl", argv, { env, encoding: "utf8", timeout: 15_000, maxBuffer: 32 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.signal || result.status !== 0) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the native ${step} request did not confirm completion; its exact user-unit state must be inspected before reconciliation`, { target: { unit, step } });
}

/** A verified source file and exact native fragment are prerequisites; a nominally enabled
 *  name cannot stand in for an inactive, unchanged unit with no drop-ins. */
export function submitSystemdUnitControl(operation: "start" | "stop", unit: string, env?: NodeJS.ProcessEnv): void {
  if (process.platform !== "linux" || !isOwnedUnitName(unit)) throw new CommandFailure("refused", "USAGE_INVALID", "the native service control needs one exact owned unit");
  const result = spawnSync("systemctl", ["--user", "--no-ask-password", "--no-pager", operation, unit], { env, encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.signal || result.status !== 0) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the native ${operation} request did not confirm completion; it was not retried`, { target: { unit, operation } });
}

export function exactSystemdUnit(native: ReturnType<typeof observeRecordedSupervisor>, autostart: "enabled" | "disabled" = "enabled") {
  return native.state === "observed" && native.loadState === "loaded" && native.unitFileState === autostart && !native.daemonReloadRequired && !native.dropInsReported;
}

export function systemdServiceExit(value: ServiceInstance, native: ReturnType<typeof observeRecordedSupervisor>, main: MainExit) {
  if (!exactSystemdUnit(native) || !value.supervisorInvocationId || native.invocationId !== value.supervisorInvocationId ||
      !["inactive", "failed"].includes(native.activeState ?? "") || native.mainPid !== null || !main.exit || !value.process ||
      main.pid !== value.process.pid || !["gone", "foreign-pid"].includes(observeServiceProcess(value))) return;
  return { state: native.activeState === "failed" ? "failed" as const : "stopped" as const, exit: main.exit, readiness: "not-checked" as const };
}

export function settledSystemdUnit(value: ServiceInstance, native: ReturnType<typeof observeRecordedSupervisor>, exit: ReturnType<typeof systemdServiceExit>) {
  if (!exactSystemdUnit(native) || native.mainPid !== null) return false;
  if (exit) return true;
  return ["stopped", "failed"].includes(value.state) && ["gone", "previous-boot"].includes(observeServiceProcess(value)) &&
    (native.activeState === "inactive" || native.activeState === "failed" && value.state === "failed" && Boolean(native.invocationId) && native.invocationId === value.supervisorInvocationId);
}

export function assertSystemdUnitAbsent(unit: string, unitPath: string): void {
  if (process.platform !== "linux" || !/^cotal-[0-9a-f]{64}\.service$/.test(unit)) throw new CommandFailure("refused", "USAGE_INVALID", "native removal requires one exact owned unit name");
  try {
    protectedLocalDirectory(dirname(unitPath));
    lstatSync(unitPath);
    throw new Error("unit file still present");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the removed unit path did not confirm absence under its original physical parent"); }
  const requested = ["Id", "LoadState", "ActiveState", "UnitFileState", "MainPID", "FragmentPath", "NeedDaemonReload", "DropInPaths"] as const;
  const result = spawnSync("systemctl", ["--user", "show", unit, ...requested.map((name) => `--property=${name}`), "--all", "--no-pager", "--no-ask-password"], { encoding: "utf8", timeout: 1500, maxBuffer: 32 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.signal || result.status !== 0 || typeof result.stdout !== "string") throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the native user manager did not confirm absence of the exact unit after reload");
  const values = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const index = line.indexOf("=");
    if (index < 1 || !requested.includes(line.slice(0, index) as typeof requested[number]) || values.has(line.slice(0, index))) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the native absent-unit response is incomplete or ambiguous");
    values.set(line.slice(0, index), line.slice(index + 1));
  }
  if (values.size !== requested.length || values.get("Id") !== unit || values.get("LoadState") !== "not-found" || values.get("ActiveState") !== "inactive" || !["", "disabled"].includes(values.get("UnitFileState") ?? "invalid") || values.get("MainPID") !== "0" || values.get("FragmentPath") !== "" || values.get("NeedDaemonReload") !== "no" || values.get("DropInPaths") !== "") throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the user manager has not established an absent, unloaded, inactive exact unit");
}

export function assertSystemdInstallState(instance: ServiceInstance, unit: string, unitPath: string, autostart: "disabled" | "enabled", failedInvocation?: string): void {
  const native = observeRecordedSupervisor(instance, { mechanism: "systemd-user", fileObservation: "matches-recorded-bytes", unit, unitPath });
  if (!exactSystemdUnit(native, autostart) || native.mainPid !== null || !(native.activeState === "inactive" || native.activeState === "failed" && failedInvocation && native.invocationId === failedInvocation)) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the native user manager did not confirm an unchanged, inactive unit with the required autostart state; no further install effect was submitted", { target: { unit, instanceId: instance.instanceId, observed: native.state, loadState: native.loadState, activeState: native.activeState, unitFileState: native.unitFileState } });
}
