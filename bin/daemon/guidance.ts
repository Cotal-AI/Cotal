import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { debuglog } from "node:util";
import { authDir, codeSpan, CommandFailure, findPreparedSpace, hasUserAuthState, homeCotalDir, isMeshRegistryError, meshFile, meshesDir, MeshRegistryError, oneLine, preparedSpacesDir, readMeshRegistry, resolveOnPath, shellPath, windowsShellWord, type MeshEntry, type PreparedSpace, type Presentation } from "@cotal-ai/workspace";
import type { AccountComputerStatus } from "./account-state.js";
import { EndpointRefusal, type DaemonPaths, type EndpointProblemCode } from "./endpoint.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";
import { appInstallation, repairMovesFrom } from "./installation-version.js";
import { system32 } from "./install-win32.js";
import { unitReceiptFile } from "./install-receipt.js";
import { nativeRun } from "./install-native-run.js";
import type { NativeResult } from "./install.js";
import { windowsPowerShellModules } from "./windows-powershell-modules.js";

const REFUSAL: Record<EndpointProblemCode, { code: "UNSUPPORTED" | "TARGET_UNAVAILABLE" | "CONFLICT" | "PERMISSION_DENIED"; remedy?: string | ((home?: string) => string) }> = {
  UNSUPPORTED_PLATFORM: { code: "UNSUPPORTED" },
  NO_RUNTIME_DIR: { code: "TARGET_UNAVAILABLE", remedy: "Use a private runtime directory provisioned by systemd-logind or pam_rundir, or create one owned by your user with mode 0700 and set XDG_RUNTIME_DIR to it" },
  NOT_RUNNING: { code: "TARGET_UNAVAILABLE", remedy: home => `start it with ${codeSpan(daemonCommandCopy("serve", home))}` },
  ALREADY_RUNNING: { code: "CONFLICT", remedy: home => `run ${codeSpan(daemonCommandCopy("status", home))} for the same daemon home; inspect the conflicting endpoint with your operating system before changing it. No foreign endpoint was removed` },
  DIR_NOT_DIRECTORY: { code: "PERMISSION_DENIED", remedy: "inspect the path; nothing was changed" },
  DIR_SYMLINK: { code: "PERMISSION_DENIED", remedy: "inspect the path; nothing was changed" },
  DIR_WRONG_OWNER: { code: "PERMISSION_DENIED", remedy: "inspect the path; nothing was changed" },
  DIR_WRONG_MODE: { code: "PERMISSION_DENIED", remedy: "inspect the directory's permissions before retrying" },
  SOCKET_NOT_SOCKET: { code: "PERMISSION_DENIED", remedy: "inspect the path; nothing was removed" },
  SOCKET_LOCK_UNSAFE: { code: "PERMISSION_DENIED", remedy: "inspect the daemon socket lock with your operating system; nothing was removed" },
  SOCKET_WRONG_OWNER: { code: "PERMISSION_DENIED", remedy: "inspect the path; nothing was removed" },
  SOCKET_WRONG_MODE: { code: "PERMISSION_DENIED", remedy: "inspect the endpoint owner and protection with your operating system; its permissions differ from the daemon contract and were not repaired" },
  PEER_UID_MISMATCH: { code: "PERMISSION_DENIED", remedy: "another user's process holds the daemon endpoint; nothing was sent" },
  PEER_NOT_LOCK_OWNER: { code: "PERMISSION_DENIED", remedy: "inspect the conflicting listener with your operating system. For the default daemon use its COTAL_HOME. For an explicit --daemon-home use the same directory as the intended daemon. No process was stopped" },
  LOCK_HELD: { code: "CONFLICT", remedy: home => `a daemon already holds this lifetime lock; run ${codeSpan(daemonCommandCopy("status", home))}` },
};

/** Classify a local daemon endpoint refusal for commands that depend on the daemon. */
export function daemonEndpointFailure(e: EndpointRefusal, home?: string): CommandFailure {
  const r = REFUSAL[e.code];
  const remedy = e.remedy ?? (typeof r.remedy === "function" ? r.remedy(home) : r.remedy);
  return new CommandFailure("refused", r.code, e.message, { ...(remedy ? { remedy } : {}), native: { code: e.code, ...(e.runtimeCause ? { detail: { runtimeCause: e.runtimeCause } } : {}) } });
}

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

/** On Windows the app's own program starts its service and hands on a fixed list of variables. `COTAL_HOME` is not on it. */
const serviceOfTheApp = (): boolean => process.platform === "win32" && existsSync(fileURLToPath(new URL("../../desktop-runtime.json", import.meta.url)));

/** A default install whose shell home the service will not resolve. An unreadable or uncertain
 *  service environment changes nothing: the install keeps the refusal it already had. */
export function serviceHomeMismatch(env: NodeJS.ProcessEnv = process.env, readAccount: WindowsAccountReader = readWindowsAccount, ofTheApp = serviceOfTheApp()): CommandFailure | undefined {
  if (process.platform !== "linux" && process.platform !== "darwin" && process.platform !== "win32") return undefined;
  const environment = readServiceEnvironment(env, readAccount);
  if (environment === undefined) return undefined;
  if (ofTheApp) environment.delete("COTAL_HOME");
  const serviceHome = serviceResolvedHome(environment);
  if (serviceHome === undefined) return undefined;
  const shellHome = homeCotalDir();
  if (process.platform === "win32" && !env.COTAL_HOME && !environment.has("COTAL_HOME")) {
    const shellLocal = env.LOCALAPPDATA;
    const accountLocal = windowsProfileLocal(environment);
    // Compare the parents first: realpath cannot resolve a Cotal child that does not exist yet.
    if (shellLocal && accountLocal && sameDirectory(shellLocal, accountLocal)) return undefined;
  } else if (process.platform !== "win32" && !env.COTAL_HOME && !environment.has("COTAL_HOME") && sameAccountHome(environment)) return undefined;
  if (sameDirectory(shellHome, serviceHome)) return undefined;
  const remedy = serviceHomeRemedy(environment, env);
  if (!remedy) return undefined;
  // With the other home every command refuses a service that was set up from this one, so it has to go first.
  const recorded = process.platform !== "win32" && serviceRecorded(join(shellHome, "daemon"));
  return new CommandFailure("refused", "CONFLICT", `this shell resolves the daemon home to ${shellHome}, but the background service resolves it to ${serviceHome}. Nothing was registered.${recorded ? " An earlier service was set up from this shell, and it can be removed only from here. Remove it first." : ""}`, {
    remedy: recorded ? `cotal daemon stop && cotal daemon uninstall; ${remedy}` : remedy,
  });
}

/** Whether a daemon folder holds the record of a service. One that can't be looked at counts as there. */
function serviceRecorded(state: string): boolean {
  try { lstatSync(unitReceiptFile({ state })); return true; }
  catch (error) { return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""); }
}

/** `NODE_DEBUG=cotal` prints why the service home check made no decision. */
const debug = debuglog("cotal");

/** The environment a default service starts with, read once. Undefined means the read failed or a
 *  value could not be resolved with certainty, so this check adds no refusal. */
function readServiceEnvironment(env: NodeJS.ProcessEnv, readAccount: WindowsAccountReader): Map<string, string> | undefined {
  try {
    if (process.platform === "linux") return linuxServiceEnvironment(env);
    if (process.platform === "darwin") return macosServiceEnvironment(env);
    if (process.platform === "win32") {
      const environment = windowsServiceEnvironment(readAccount(env));
      if (environment === undefined) debug("service home check made no decision: the account read gave no usable profile");
      return environment;
    }
  } catch (error) {
    if (error instanceof CommandFailure) return undefined;
    throw error;
  }
  return undefined;
}

/** launchd starts a LaunchAgent with the account's own home, whatever `HOME` this shell has, and with the `COTAL_HOME` that
 *  `launchctl setenv` gave every program of the account. Without both answers the environment is unknown. */
export function macosServiceEnvironment(env: NodeJS.ProcessEnv, account: () => { readonly homedir: string } = userInfo, read = serviceRead): Map<string, string> | undefined {
  const values = new Map<string, string>();
  try { values.set("HOME", account().homedir); }
  catch (error) {
    debug("service home check made no decision: the account could not be looked up: %s", (error as Error).message);
    return undefined;
  }
  const out = read("/bin/launchctl", ["getenv", "COTAL_HOME"], env);
  if (out === undefined || out.status !== 0) return undefined;
  const cotalHome = out.stdout.replace(/\n$/u, "");
  if (cotalHome) values.set("COTAL_HOME", cotalHome);
  return values;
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
  windowsPowerShellModules("Utility"),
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

/** The account values the Windows service starts with, read from the registry without expanding them. */
export function readWindowsAccount(env: NodeJS.ProcessEnv): WindowsAccountValues | undefined {
  const out = serviceRead(system32("WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(READ_WINDOWS_HOME, "utf16le").toString("base64")], env);
  if (out !== undefined && out.status !== 0) debug("account read exited with status %s: %s", out.status, out.detail);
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
  if (process.platform !== "win32") {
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

/** One native read. A missing tool, a hang, or a failed start is unknown rather than a new refusal.
 *  Windows PowerShell can take several seconds to start on a busy computer, so the bound leaves room for it. */
function serviceRead(file: string, args: readonly string[], env: NodeJS.ProcessEnv): NativeResult | undefined {
  try { return nativeRun(file, args, env, 15_000); }
  catch (error) {
    if (!(error instanceof CommandFailure)) throw error;
    debug("service home read gave no answer: %s", error.message);
    return undefined;
  }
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

/** This shell's home folder is the one the service starts with, on Linux and macOS. */
function sameAccountHome(environment: ReadonlyMap<string, string>): boolean {
  const home = environment.get("HOME");
  return home !== undefined && sameDirectory(homedir(), home);
}

/** A shell change that resolves the same directory the service will use.
 *  The step names no flag. Removing a shell `COTAL_HOME` is the whole Windows step only when
 *  `LOCALAPPDATA` is already the account value and the account has no `COTAL_HOME` of its own. */
function serviceHomeRemedy(environment: ReadonlyMap<string, string>, env: NodeJS.ProcessEnv): string | undefined {
  if (process.platform === "win32") return windowsHomeRemedy(environment, env);
  const serviceHome = environment.get("COTAL_HOME");
  if (serviceHome !== undefined) return `export COTAL_HOME=${shellPath(serviceHome)}`;
  const steps = [...(env.COTAL_HOME ? ["unset COTAL_HOME"] : []), ...(sameAccountHome(environment) ? [] : [`export HOME=${shellPath(environment.get("HOME")!)}`])];
  return steps.join("; ");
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

/** Where Repair can move the service here, the sentence says how. A service of the app stays with the app, so there it says nothing about moving. */
export function foreignDaemonUpdateReport(entry: string): string {
  const move = !appInstallation(entry) && repairMovesFrom(entry) ? ` To run it from this installation, use ${codeSpan("cotal daemon repair")}.` : "";
  return `machine daemon: the background service belongs to another Cotal installation (${entry}). This update did not start or stop it.${move}`;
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

function shellArg(value: string): string {
  return process.platform === "win32"
    ? windowsShellWord(value) ?? `'${value.replaceAll("'", "''")}'`
    : shellPath(value);
}

/** A copyable command for this daemon. Tuples keep option values distinct from boolean flags;
 *  leading-hyphen values need `=` even when shell-quoted. */
export function daemonCommandCopy(op: string, home?: string, args: readonly (string | readonly [string, string])[] = []): string {
  const words: (string | readonly [string, string])[] = ["cotal", "daemon", op, ...args];
  if (home !== undefined && home !== homeCotalDir()) words.push(["--daemon-home", home]);
  return words.map(word => typeof word === "string" ? shellArg(word)
    : `${word[0]}${word[1].startsWith("-") ? "=" : " "}${shellArg(word[1])}`).join(" ");
}

function cotalCommandCopy(op: string, args: readonly (string | readonly [string, string])[] = []): string {
  const words: (string | readonly [string, string])[] = ["cotal", op, ...args];
  return words.map(word => typeof word === "string" ? shellArg(word)
    : `${word[0]}${word[1].startsWith("-") ? "=" : " "}${shellArg(word[1])}`).join(" ");
}

type UnreadableRecordSource = "mesh-dir" | "mesh-record" | "prepared";

function unreadableSpaceRecordRefusal(space: string, error: MeshRegistryError, source: UnreadableRecordSource): CommandFailure {
  const file = oneLine(error.file);
  const forgetCommand = codeSpan(cotalCommandCopy("space", ["forget", ...(space.startsWith("-") ? ["--", space] : [space])]));
  const summary = error.summary
    ? `${oneLine(error.summary).replace(/^mesh registry file /, "Space registration file ")}.`
    : undefined;
  const message = summary
    ?? (source === "mesh-dir"
      ? `The space registrations folder ${file} could not be read.`
      : source === "prepared" && error.file === preparedSpacesDir()
        ? `The prepared spaces folder ${file} could not be read.`
        : source === "prepared"
          ? `Prepared space record ${file} cannot be read as a valid record.`
          : `Space registration file ${file} cannot be read as a valid record.`);
  const remedy = error.remedy ?? (source === "mesh-dir" || (source === "prepared" && error.file === preparedSpacesDir())
    ? `Restore read access to ${shellArg(error.file)}, then try again.`
    : `Restore ${shellArg(error.file)} from backup, or remove it with ${forgetCommand}.`);
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", message, {
    target: { space, file: error.file },
    remedy,
    native: { code: "UNAVAILABLE" },
    cause: error,
  });
}

function accountDesiredRefusal(space: string, summary: string, account: AccountComputerStatus | undefined, idpUrl: string | undefined, home?: string): CommandFailure | undefined {
  const accounts = account?.accounts?.length ? account.accounts : (account ? [account] : []);
  const desired = account?.spaces.find(row => row.space === space && row.desired);
  if (!desired) return undefined;
  const holding = accounts.find(entry => entry.spaces.some(row => row.space === space && row.desired))
    ?? (accounts.length === 1 ? accounts[0] : undefined);
  const provider = holding?.idpUrl ?? idpUrl;
  const statusCommand = codeSpan(daemonCommandCopy("status", home));
  if (desired.observed === "removed on this computer") {
    return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `Space ${space} was disconnected on this computer, so the background service is not hosting its Manager. ${summary}`, {
      target: { space },
      remedy: `Run ${codeSpan(daemonCommandCopy("setup", home, [["--space", space], ...(accounts.length > 1 && provider ? [["--idp", provider] as const] : [])]))} to reconnect it here.`,
      native: { code: "ACCOUNT_DESIRED" },
    });
  }
  if (holding?.mode === "sign-in-required") {
    return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `Space ${space} is turned on for this computer, and its account requires sign-in before the background service can host its Manager. ${summary}`, {
      target: { space },
      remedy: provider ? `Run ${codeSpan(daemonCommandCopy("login", home, [["--idp", provider]]))} to restore sign-in.` : `Inspect ${statusCommand} for the account's sign-in state.`,
      native: { code: "ACCOUNT_DESIRED" },
    });
  }
  if (desired.lastRefusal) {
    const setupArgs = accounts.length > 1 && provider ? [["--idp", provider] as const] : [];
    // A service from before this version refuses to host a space while no agent app is installed.
    const remedy = desired.lastRefusal === "no available application"
      ? `Install an agent application, then run ${codeSpan(daemonCommandCopy("setup", home, setupArgs))} in a terminal that finds it.`
      : (desired.lastRefusal === "not-signed-in" || desired.lastRefusal === "credential-expired") && provider
        ? `Run ${codeSpan(daemonCommandCopy("login", home, [["--idp", provider]]))} to restore sign-in.`
        : desired.custodyRecovery
          ? "Open the Cotal app and choose Move to this account to confirm moving this connection."
          : `Inspect ${statusCommand} for the account computer status. The background service retries automatically.`;
    return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `Space ${space} is turned on for this computer, but its Manager could not start. Reason: ${oneLine(desired.lastRefusal).replace(/\.$/, "")}. ${summary}`, {
      target: { space },
      remedy,
      native: { code: "ACCOUNT_DESIRED" },
    });
  }
  if (holding?.message) {
    return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `Space ${space} is turned on for this computer, but the background service could not update the account connection. Reason: ${oneLine(holding.message).replace(/\.$/, "")}. ${summary}`, {
      target: { space },
      remedy: `Inspect ${statusCommand} for the account computer status. The background service retries automatically.`,
      native: { code: "ACCOUNT_DESIRED" },
    });
  }
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `Space ${space} is turned on for this computer, and the background service hasn't started its Manager yet. ${summary}`, {
    target: { space },
    remedy: `Nothing needs to be run. Check ${statusCommand} again shortly.`,
    native: { code: "ACCOUNT_DESIRED" },
  });
}

function unregisteredSpaceRemedy(space: string, account: AccountComputerStatus | undefined, home?: string): string {
  const accounts = account?.accounts?.length ? account.accounts : (account ? [account] : []);
  const signedIn = accounts.filter(entry => entry.idpUrl && (entry.mode === "account" || entry.mode === "per-space"));
  if (signedIn.length > 0) {
    return `Run ${codeSpan(daemonCommandCopy("setup", home, [["--space", space]]))} to discover this space from your signed-in account and host its Manager here.`;
  }
  if (account?.mode === "sign-in-required" && account.idpUrl) {
    return `Run ${codeSpan(daemonCommandCopy("setup", home, [["--space", space], ["--idp", account.idpUrl]]))} to sign in and host its Manager here.`;
  }
  return "Run `cotal space` to list the spaces registered on this computer.";
}

/** Refuse `daemon status --space` when the daemon does not host a Manager for `space`. */
export function unhostedManagerStatusRefusal(space: string, hostedSpaces: readonly string[], home?: string, account?: AccountComputerStatus): CommandFailure {
  const hosted = [...new Set(hostedSpaces)].sort();
  const hostedList = hosted.length ? `Spaces hosted by the background service: ${hosted.join(", ")}.` : undefined;
  const noHostedSpaces = "The background service is not hosting any spaces.";
  let entry: MeshEntry | undefined;
  let prepared: PreparedSpace | undefined;
  let readingPrepared = false;
  try {
    const { entries, unusable } = readMeshRegistry();
    const ownUnusable = unusable.find(error => error.file === meshFile(space));
    if (ownUnusable) return unreadableSpaceRecordRefusal(space, ownUnusable, "mesh-record");
    entry = entries.find(item => item.space === space);
    if (!entry) {
      readingPrepared = true;
      const found = findPreparedSpace(space);
      if (found) {
        try {
          if (!hasUserAuthState(found.root, space, { readOnly: true })) prepared = found;
        } catch (authError) {
          const authFile = (authError as NodeJS.ErrnoException).path ?? authDir(found.root);
          return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `User-auth state in ${oneLine(authFile)} could not be read.`, {
            target: { space, file: authFile },
            remedy: `Restore read access to ${shellArg(authFile)}, then try again.`,
            native: { code: "UNAVAILABLE" },
            cause: authError,
          });
        }
      }
    }
  } catch (error) {
    if (!isMeshRegistryError(error)) throw error;
    const source: UnreadableRecordSource = readingPrepared ? "prepared" : error.file === meshesDir() ? "mesh-dir" : "mesh-record";
    return unreadableSpaceRecordRefusal(space, error, source);
  }
  const desired = accountDesiredRefusal(space, hostedList ?? noHostedSpaces, account, entry?.userAuth?.idp.url, home);
  if (desired) return desired;
  if (!entry && !prepared) {
    const summary = hostedList ?? noHostedSpaces;
    return new CommandFailure("refused", "TARGET_NOT_FOUND", `Space ${space} is not registered on this computer. ${summary}`, {
      target: { requested: space },
      remedy: unregisteredSpaceRemedy(space, account, home),
      native: { code: "NOT_REGISTERED" },
    });
  }
  const summary = hostedList ?? "It is not hosting any spaces.";
  if (entry?.origin !== "up" && entry?.mode === "user" && entry.userAuth?.remote === true) {
    const setupCommand = codeSpan(daemonCommandCopy("setup", home, [["--space", space]]));
    return new CommandFailure("refused", "TARGET_NOT_FOUND", `The background service does not host a Manager for ${space}. ${summary}`, {
      target: { space },
      remedy: `Run ${setupCommand} to host its Manager here.`,
      native: { code: "NOT_REQUESTED" },
    });
  }
  const statusCommand = codeSpan(cotalCommandCopy("status", [["--space", space]]));
  if (entry?.origin === "manual" && (entry.mode === "open" || entry.mode === "auth")) {
    return new CommandFailure("refused", "TARGET_NOT_FOUND", `The background service hosts Managers only for spaces that sign in through a provider. The Manager for ${space} runs where its broker runs. ${hostedList ?? noHostedSpaces}`, {
      target: { space },
      remedy: `Run ${statusCommand} to inspect the space.`,
      native: { code: "NOT_REQUESTED" },
    });
  }
  const localRoot = entry?.root ?? prepared!.root;
  return new CommandFailure("refused", "TARGET_NOT_FOUND", `The background service does not run local spaces, so it does not host a Manager for ${space} (${oneLine(localRoot)}). ${summary}`, {
    target: { space },
    remedy: entry
      ? `Run ${statusCommand} to inspect its local stack in ${oneLine(localRoot)}.`
      : `Run \`cotal up\` in ${oneLine(localRoot)} to start its local stack.`,
    native: { code: "NOT_REQUESTED" },
  });
}

export function otherRuntimeRefusal(error: unknown, paths: DaemonPaths, home?: string): unknown {
  if (process.platform !== "linux" || !(error instanceof EndpointRefusal) || (error.code !== "NOT_RUNNING" && error.code !== "LOCK_HELD")) return error;
  const holder = readLifetimeRecord(paths.lock);
  if (!holder?.socket || holder.socket.path === paths.socket || !holder.start || processBirth(holder.pid) !== holder.start) return error;
  return new EndpointRefusal(error.code, `${error.message}. The live daemon recorded a socket in a different runtime directory.`,
    `use the same XDG_RUNTIME_DIR as the running daemon, then run ${codeSpan(daemonCommandCopy("status", home))}`);
}
