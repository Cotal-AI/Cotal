import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { codeSpan, CommandFailure, homeCotalDir, resolveOnPath, shellPath, windowsShellWord, type Presentation } from "@cotal-ai/workspace";
import { EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";
import { system32 } from "./install-win32.js";
import { nativeRun } from "./install-native-run.js";
import type { NativeResult } from "./install.js";

/** An unavailable systemd installation is different from an unreachable systemd user manager. */
export function daemonServiceRequirement(home?: string): CommandFailure | undefined {
  if (process.platform !== "linux" || (existsSync("/run/systemd/system") && resolveOnPath("systemctl"))) return undefined;
  return new CommandFailure("refused", "UNSUPPORTED", "The Linux background service requires systemd. This environment does not provide both a running systemd and systemctl on PATH.", {
    remedy: `Manage an existing systemd service from an environment with systemd and systemctl on PATH as the same user. If no daemon is installed or running, run ${codeSpan(daemonCommandCopy("serve", home))} under your own supervisor. Use \`cotal update --self\` for manual updates.`,
  });
}

/** Account values a default Windows service starts with. A missing profile, or a value that still
 *  names a variable, is omitted so the check adds no refusal. */
export interface WindowsAccountValues {
  /** ProfileImagePath after only a leading `%SystemDrive%` is expanded. */
  readonly profile?: string;
  /** Effective user or machine `COTAL_HOME`, when present. */
  readonly cotalHome?: string;
}

/** Reads the account the Windows service starts as, using PowerShell from the Windows directory. */
export type WindowsAccountReader = (env: NodeJS.ProcessEnv) => WindowsAccountValues | undefined;

/** A default install whose shell home the service will not resolve. An unreadable or uncertain
 *  service environment changes nothing: the install keeps the refusal it already had. */
export function serviceHomeMismatch(env: NodeJS.ProcessEnv = process.env, readAccount: WindowsAccountReader = readWindowsAccount): CommandFailure | undefined {
  if (process.platform !== "linux" && process.platform !== "win32") return undefined;
  // Linux checks only a shell COTAL_HOME. Windows always checks: clearing LOCALAPPDATA still
  // leaves the service on the account value, which is the reported mismatch.
  if (process.platform === "linux" && !env.COTAL_HOME) return undefined;
  const environment = readServiceEnvironment(env, readAccount);
  if (environment === undefined) return undefined;
  const serviceHome = serviceResolvedHome(environment);
  if (serviceHome === undefined) return undefined;
  const shellHome = homeCotalDir();
  if (process.platform === "win32" && !env.COTAL_HOME && !environment.has("COTAL_HOME")) {
    const shellLocal = env.LOCALAPPDATA;
    const accountLocal = windowsProfileLocal(environment);
    // Compare the parents first: realpath cannot resolve a Cotal child that does not exist yet.
    if (shellLocal && accountLocal && sameDirectory(shellLocal, accountLocal)) return undefined;
  }
  if (sameDirectory(shellHome, serviceHome)) return undefined;
  const remedy = serviceHomeRemedy(environment, env);
  if (!remedy) return undefined;
  return new CommandFailure("refused", "CONFLICT", `this shell resolves the daemon home to ${shellHome}, but the background service resolves it to ${serviceHome}. Nothing was registered.`, {
    remedy,
  });
}

/** The environment a default service starts with, read once. Undefined means the read failed or a
 *  value could not be resolved with certainty, so this check adds no refusal. */
function readServiceEnvironment(env: NodeJS.ProcessEnv, readAccount: WindowsAccountReader): Map<string, string> | undefined {
  try {
    if (process.platform === "linux") return linuxServiceEnvironment(env);
    if (process.platform === "win32") return windowsServiceEnvironment(readAccount(env));
  } catch (error) {
    if (error instanceof CommandFailure) return undefined;
    throw error;
  }
  return undefined;
}

/** `HOME` and `COTAL_HOME` of the systemd user manager. */
function linuxServiceEnvironment(env: NodeJS.ProcessEnv): Map<string, string> | undefined {
  const systemctl = resolveOnPath("systemctl", env);
  if (!systemctl) return undefined;
  const out = serviceRead(systemctl, ["--user", "show-environment"], env);
  if (out === undefined || out.status !== 0) return undefined;
  const values = new Map<string, string>();
  for (const line of out.stdout.split("\n")) {
    if (!line) continue;
    const index = line.indexOf("=");
    if (index < 1) return undefined;
    const name = line.slice(0, index);
    if (name !== "HOME" && name !== "COTAL_HOME") continue;
    if (values.has(name)) return undefined;
    const decoded = systemdDirectoryValue(line.slice(index + 1));
    if (decoded === undefined) return undefined;
    values.set(name, decoded);
  }
  return values;
}

/** Turn the account read into the environment map, or undefined when a value is not a known literal. */
function windowsServiceEnvironment(read: WindowsAccountValues | undefined): Map<string, string> | undefined {
  if (!read?.profile || !windowsLiteralPath(read.profile)) return undefined;
  const values = new Map<string, string>([["USERPROFILE", read.profile]]);
  if (read.cotalHome !== undefined) values.set("COTAL_HOME", read.cotalHome);
  return [...values.values()].every(windowsLiteralPath) ? values : undefined;
}

/** Read raw registry values without expanding them against the calling shell. */
const READ_WINDOWS_HOME = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false, $true)",
  "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$machine = [Microsoft.Win32.Registry]::LocalMachine",
  "$user = [Microsoft.Win32.Registry]::CurrentUser",
  "$profile = $machine.OpenSubKey('SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\' + $sid)",
  "$machineEnv = $machine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')",
  "$userEnv = $user.OpenSubKey('Environment')",
  "function Read-Value($key, $name) { if ($null -ne $key) { return ,($key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)) } }",
  "function Read-Env($key) { @{ COTAL_HOME = (Read-Value $key 'COTAL_HOME'); hasLocalAppData = ($null -ne $key -and $key.GetValueNames() -contains 'LOCALAPPDATA') } }",
  "$drive = [IO.Path]::GetPathRoot([Environment]::SystemDirectory).Substring(0, 2)",
  "ConvertTo-Json -Compress -InputObject @{ profile = (Read-Value $profile 'ProfileImagePath'); systemDrive = $drive; machine = (Read-Env $machineEnv); user = (Read-Env $userEnv) }",
].join("\n");

function readWindowsAccount(env: NodeJS.ProcessEnv): WindowsAccountValues | undefined {
  const out = serviceRead(system32("WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(READ_WINDOWS_HOME, "utf16le").toString("base64")], env);
  return out?.status === 0 ? parseWindowsHome(out.stdout) : undefined;
}

type WindowsHomeLayer = Record<"COTAL_HOME" | "hasLocalAppData", unknown>;

/** The user's COTAL_HOME wins over the machine value. A registry LOCALAPPDATA may differ from
 *  the logon value, so its presence makes the service environment unknown. */
export function parseWindowsHome(stdout: string): WindowsAccountValues | undefined {
  let read: { profile?: unknown; systemDrive?: unknown; machine?: WindowsHomeLayer; user?: WindowsHomeLayer } | null;
  try { read = JSON.parse(stdout.replace(/^\uFEFF/, "")); }
  catch { return undefined; }
  if (typeof read?.profile !== "string" || !read.machine || !read.user) return undefined;
  if (read.machine.hasLocalAppData !== false || read.user.hasLocalAppData !== false) return undefined;
  const drive = read.systemDrive;
  const profile = read.profile.replace(/^%SystemDrive%/i, (prefix) => typeof drive === "string" && /^[A-Za-z]:$/.test(drive) ? drive : prefix);
  if (!windowsLiteralPath(profile)) return undefined;
  const cotalHome = read.user.COTAL_HOME ?? read.machine.COTAL_HOME;
  if (cotalHome !== null && (typeof cotalHome !== "string" || !windowsLiteralPath(cotalHome))) return undefined;
  return { profile, ...(cotalHome === null ? {} : { cotalHome }) };
}

function windowsLiteralPath(value: string): boolean {
  return /^[A-Za-z]:\\/.test(value) && value.length <= 4096 && !/[%\u0000-\u001f\u007f\ufffd]/u.test(value);
}

/** The Cotal directory a default service resolves from the environment it will actually start with. */
function serviceResolvedHome(environment: ReadonlyMap<string, string>): string | undefined {
  const override = environment.get("COTAL_HOME");
  if (override !== undefined) return absoluteServicePath(override) ? override : undefined;
  if (process.platform === "linux") {
    const home = environment.get("HOME");
    return home && absoluteServicePath(home) ? join(home, ".cotal") : undefined;
  }
  const local = windowsProfileLocal(environment);
  return local && absoluteServicePath(local) ? join(local, "Cotal") : undefined;
}

function windowsProfileLocal(environment: ReadonlyMap<string, string>): string | undefined {
  const profile = environment.get("USERPROFILE");
  return profile ? join(profile, "AppData", "Local") : undefined;
}

/** One native read. A missing tool, a hang, or a failed start is unknown rather than a new refusal. */
function serviceRead(file: string, args: readonly string[], env: NodeJS.ProcessEnv): NativeResult | undefined {
  try { return nativeRun(file, args, env, 2_000); }
  catch (error) { if (error instanceof CommandFailure) return undefined; throw error; }
}

/** Decode systemctl's shell_maybe_quote(..., SHELL_ESCAPE_POSIX), never shell evaluation. A value
 *  this cannot decode is uncertain, so this check adds no refusal. The user-manager directory read
 *  reports the same bytes as its own refusal, and that refusal must not become one here. */
function systemdDirectoryValue(value: string): string | undefined {
  if (!value.startsWith("$'")) return value;
  if (!value.endsWith("'")) return undefined;
  const bytes: Buffer[] = [];
  const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"' };
  const body = value.slice(2, -1);
  for (let i = 0; i < body.length;) {
    if (body[i] === "'") return undefined;
    if (body[i] !== "\\") {
      const end = body.indexOf("\\", i);
      const text = body.slice(i, end < 0 ? undefined : end);
      if (text.includes("'")) return undefined;
      bytes.push(Buffer.from(text));
      i += text.length;
      continue;
    }
    const escaped = body[++i];
    if (escaped !== undefined && Object.hasOwn(escapes, escaped)) { bytes.push(Buffer.from(escapes[escaped]!)); i++; }
    else {
      const octal = body.slice(i, i + 3);
      if (!/^[0-3][0-7]{2}$/.test(octal)) return undefined;
      bytes.push(Buffer.from([Number.parseInt(octal, 8)]));
      i += 3;
    }
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes)); }
  catch { return undefined; }
}

function absoluteServicePath(value: string): boolean {
  return isAbsolute(value) && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** Existing directories compare by their real path. A directory that is not created yet compares
 *  by its resolved spelling, and on Windows that spelling ignores case. */
function sameDirectory(left: string, right: string): boolean {
  const key = (value: string): string => {
    const resolved = resolve(value);
    try { return realpathSync.native(resolved); }
    catch { return process.platform === "win32" ? resolved.toLowerCase() : resolved; }
  };
  return key(left) === key(right);
}

/** A shell change that resolves the same directory the service will use.
 *  The step names no flag. Removing a shell `COTAL_HOME` is the whole Windows step only when
 *  `LOCALAPPDATA` is already the account value and the account has no `COTAL_HOME` of its own. */
function serviceHomeRemedy(environment: ReadonlyMap<string, string>, env: NodeJS.ProcessEnv): string | undefined {
  if (process.platform === "win32") return windowsHomeRemedy(environment, env);
  if (env.COTAL_HOME && !environment.has("COTAL_HOME")) return "unset COTAL_HOME";
  const serviceHome = serviceResolvedHome(environment);
  return serviceHome ? `export COTAL_HOME=${shellPath(serviceHome)}` : "unset COTAL_HOME";
}

function powershellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function windowsHomeRemedy(environment: ReadonlyMap<string, string>, env: NodeJS.ProcessEnv): string | undefined {
  const accountHome = environment.get("COTAL_HOME");
  if (accountHome !== undefined) return windowsRetry(`$env:COTAL_HOME = ${powershellLiteral(accountHome)}`);
  const accountLocal = windowsProfileLocal(environment);
  const shellLocal = env.LOCALAPPDATA;
  const localMatches = shellLocal !== undefined && accountLocal !== undefined && sameDirectory(shellLocal, accountLocal);
  const steps: string[] = [];
  if (accountLocal !== undefined && !localMatches) steps.push(`$env:LOCALAPPDATA = ${powershellLiteral(accountLocal)}`);
  if (env.COTAL_HOME) steps.push("Remove-Item Env:COTAL_HOME");
  return steps.length ? windowsRetry(steps.join("; ")) : undefined;
}

function windowsRetry(command: string): string {
  return `Run ${codeSpan(command)} in PowerShell, then run the same command again.`;
}

export function missingSpaceRemedy(home?: string, output: Presentation = "rich"): string {
  const command = daemonCommandCopy("spaces", home, output === "rich" ? [] : [`--${output}`]);
  return `Check the space name or run ${codeSpan(command)} to list the spaces this daemon sees.`;
}

export const NON_USER_AUTH_MESSAGE = "this space does not use user sign-in. The machine service hosts Managers only for user-auth participant spaces";
export const NON_USER_AUTH_REMEDY = "run `cotal up` in the folder that hosts the local space. Its stack runs the Manager";

export function foreignDaemonUpdateReport(entry: string): string {
  return `machine daemon: the background service belongs to another Cotal installation (${entry}). This update did not start or stop it.`;
}

export const windowsDaemonHomeAccess = "its owner must be you, SYSTEM or Administrators, and its Windows ACL may grant access only to those accounts";

/** Name PowerShell when its quoting is needed to copy the daemon home unchanged. */
export function windowsDaemonRemedy(op: "install" | "serve" | "start", home?: string): string {
  const shell = home !== undefined && home !== homeCotalDir() && windowsShellWord(home) === undefined ? " in PowerShell" : "";
  return `${codeSpan(daemonCommandCopy(op, home))}${shell}`;
}

export function windowsDaemonFirstStart(home?: string): string {
  return `install a scheduled task with ${windowsDaemonRemedy("install", home)}, or run the daemon in the foreground with ${windowsDaemonRemedy("serve", home)}`;
}

/** A copyable command for this daemon. Tuples keep option values distinct from boolean flags;
 *  leading-hyphen values need `=` even when shell-quoted. */
export function daemonCommandCopy(op: string, home?: string, args: readonly (string | readonly [string, string])[] = []): string {
  const quote = process.platform === "win32"
    ? (value: string) => windowsShellWord(value) ?? `'${value.replaceAll("'", "''")}'`
    : shellPath;
  const words: (string | readonly [string, string])[] = ["cotal", "daemon", op, ...args];
  if (home !== undefined && home !== homeCotalDir()) words.push(["--daemon-home", home]);
  return words.map(word => typeof word === "string" ? quote(word)
    : `${word[0]}${word[1].startsWith("-") ? "=" : " "}${quote(word[1])}`).join(" ");
}

export function otherRuntimeRefusal(error: unknown, paths: DaemonPaths, home?: string): unknown {
  if (process.platform !== "linux" || !(error instanceof EndpointRefusal) || (error.code !== "NOT_RUNNING" && error.code !== "LOCK_HELD")) return error;
  const holder = readLifetimeRecord(paths.lock);
  if (!holder?.socket || holder.socket.path === paths.socket || !holder.start || processBirth(holder.pid) !== holder.start) return error;
  return new EndpointRefusal(error.code, `${error.message}. The live daemon recorded a socket in a different runtime directory.`,
    `use the same XDG_RUNTIME_DIR as the running daemon, then run ${codeSpan(daemonCommandCopy("status", home))}`);
}
