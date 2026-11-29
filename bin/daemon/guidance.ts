import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { codeSpan, CommandFailure, homeCotalDir, resolveOnPath, shellPath, windowsShellWord, type Presentation } from "@cotal-ai/workspace";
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
  /** Literal `HKCU\Environment` `COTAL_HOME`, when that value is present. */
  readonly cotalHome?: string;
  /** Literal `HKCU\Environment` `LOCALAPPDATA`, when that value is present. */
  readonly localAppData?: string;
}

/** Reads the account the Windows service starts as. The built-in reader runs `whoami` and `reg`
 *  from the Windows directory. */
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
  if (sameDirectory(shellHome, serviceHome)) return undefined;
  return new CommandFailure("refused", "CONFLICT", `this shell resolves the daemon home to ${shellHome}, but the background service resolves it to ${serviceHome}. Nothing was registered.`, {
    remedy: serviceHomeRemedy(environment, env),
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
  if (!read?.profile || read.profile.includes("%") || !/^[A-Za-z]:\\/.test(read.profile)) return undefined;
  const values = new Map<string, string>([["USERPROFILE", read.profile]]);
  if (read.cotalHome !== undefined) values.set("COTAL_HOME", read.cotalHome);
  if (read.localAppData !== undefined) values.set("LOCALAPPDATA", read.localAppData);
  return windowsAccountValuesKnown(values) ? values : undefined;
}

/** The account profile and the account environment Task Scheduler starts with. Only `%SystemDrive%`
 *  in the profile path is expanded here. Any other expandable value is uncertain. */
function readWindowsAccount(env: NodeJS.ProcessEnv): WindowsAccountValues | undefined {
  const identity = serviceRead(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], env);
  const sid = identity?.status === 0 ? identity.stdout.trim().split(",").pop()?.replace(/^"|"$/g, "").trim() : undefined;
  if (!sid || !/^S-1-[0-9]+(?:-[0-9]+)+$/.test(sid)) return undefined;
  const profileListed = serviceRead(system32("reg.exe"), ["query", `HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\${sid}`, "/v", "ProfileImagePath"], env);
  if (profileListed === undefined || profileListed.status !== 0) return undefined;
  const profileRead = parseWindowsRegQuery(profileListed.stdout, profileListed.detail, profileListed.status, env.SystemDrive);
  if (!profileRead?.profile) return undefined;
  const listed = serviceRead(system32("reg.exe"), ["query", "HKCU\\Environment"], env);
  // A missing exit code is a hang or a signal, not a registry answer, so the account stays unknown.
  if (listed === undefined || listed.status === null) return undefined;
  const environmentRead = parseWindowsRegQuery(listed.stdout, listed.detail, listed.status, env.SystemDrive);
  if (!environmentRead) return undefined;
  if (environmentRead.missing === true) return { profile: profileRead.profile };
  return {
    profile: profileRead.profile,
    ...(environmentRead.cotalHome === undefined ? {} : { cotalHome: environmentRead.cotalHome }),
    ...(environmentRead.localAppData === undefined ? {} : { localAppData: environmentRead.localAppData }),
  };
}

/** Values from one `reg query` printout. `missing` is the answer that the key or value is absent.
 *  A duplicate of a name this check reads, or a profile path that still names another variable,
 *  is undefined, so the install adds no refusal. */
export interface WindowsRegQuery {
  readonly missing?: boolean;
  readonly cotalHome?: string;
  readonly localAppData?: string;
  readonly profile?: string;
}

const windowsRegNames = new Set(["COTAL_HOME", "LOCALAPPDATA", "ProfileImagePath"]);

/** Parse `reg.exe` text. Only `COTAL_HOME`, `LOCALAPPDATA` and `ProfileImagePath` are kept.
 *  A leading `%SystemDrive%` in the profile path expands from `systemDrive`, or `C:` when that
 *  drive is not a letter. */
export function parseWindowsRegQuery(stdout: string, detail: string, status: number, systemDrive?: string): WindowsRegQuery | undefined {
  if (status !== 0) return /ERROR:\s+The system was unable to find the specified registry key or value/i.test(detail) ? { missing: true } : undefined;
  const values = new Map<string, string>();
  for (const match of stdout.matchAll(/^\s{4}(\S+)\s{4}REG_(?:EXPAND_)?SZ\s{4}(\S.*)$/gm)) {
    const name = match[1]!;
    if (!windowsRegNames.has(name)) continue;
    if (values.has(name)) return undefined;
    values.set(name, match[2]!.trim());
  }
  const recorded = values.get("ProfileImagePath");
  let profile: string | undefined;
  if (recorded !== undefined) {
    profile = expandProfileImagePath(recorded, systemDrive);
    if (profile === undefined) return undefined;
  }
  const cotalHome = values.get("COTAL_HOME");
  const localAppData = values.get("LOCALAPPDATA");
  return {
    ...(profile === undefined ? {} : { profile }),
    ...(cotalHome === undefined ? {} : { cotalHome }),
    ...(localAppData === undefined ? {} : { localAppData }),
  };
}

/** ProfileImagePath with only its `%SystemDrive%` prefix expanded. Anything else is uncertain. */
function expandProfileImagePath(recorded: string, systemDrive: string | undefined): string | undefined {
  if (!recorded.includes("%")) return /^[A-Za-z]:\\/.test(recorded) ? recorded : undefined;
  const drive = systemDrive && /^[A-Za-z]:$/.test(systemDrive) ? systemDrive : "C:";
  const expanded = recorded.replace(/^%SystemDrive%/i, drive);
  return expanded.includes("%") || !/^[A-Za-z]:\\/.test(expanded) ? undefined : expanded;
}

/** An account `COTAL_HOME` or `LOCALAPPDATA` is used only as a literal absolute path.
 *  A value that still names a variable is not expanded: the account's own variables are not
 *  guessed, so the service home stays unknown and this check adds no refusal. */
function windowsAccountValuesKnown(values: Map<string, string>): boolean {
  for (const name of ["COTAL_HOME", "LOCALAPPDATA"]) {
    const raw = values.get(name);
    if (raw === undefined) continue;
    if (raw.includes("%") || raw.length > 4096 || /[\u0000-\u001f\u007f]/u.test(raw) || !/^[A-Za-z]:\\/.test(raw)) return false;
  }
  return true;
}

/** The Cotal directory a default service resolves from the environment it will actually start with. */
function serviceResolvedHome(environment: ReadonlyMap<string, string>): string | undefined {
  const override = environment.get("COTAL_HOME");
  if (override !== undefined) return absoluteServicePath(override) ? override : undefined;
  if (process.platform === "linux") {
    const home = environment.get("HOME");
    return home && absoluteServicePath(home) ? join(home, ".cotal") : undefined;
  }
  const profile = environment.get("USERPROFILE");
  if (!profile) return undefined;
  const local = environment.get("LOCALAPPDATA") ?? join(profile, "AppData", "Local");
  return absoluteServicePath(local) ? join(local, "Cotal") : undefined;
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

/** A shell change that resolves the same directory the service will use, then the same install.
 *  The step names no flag. Removing a shell `COTAL_HOME` is the whole Windows step only when
 *  `LOCALAPPDATA` is already the account value and the account has no `COTAL_HOME` of its own. */
function serviceHomeRemedy(environment: ReadonlyMap<string, string>, env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") return windowsHomeRemedy(environment, env);
  if (env.COTAL_HOME && !environment.has("COTAL_HOME")) return "unset COTAL_HOME";
  const serviceHome = serviceResolvedHome(environment);
  return serviceHome ? `export COTAL_HOME=${shellPath(serviceHome)}` : "unset COTAL_HOME";
}

function powershellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function windowsHomeRemedy(environment: ReadonlyMap<string, string>, env: NodeJS.ProcessEnv): string {
  const profile = environment.get("USERPROFILE");
  const accountLocal = environment.get("LOCALAPPDATA") ?? (profile ? join(profile, "AppData", "Local") : undefined);
  const shellLocal = env.LOCALAPPDATA;
  const localMatches = shellLocal !== undefined && accountLocal !== undefined && sameDirectory(shellLocal, accountLocal);
  const accountHome = environment.get("COTAL_HOME");
  if (env.COTAL_HOME && accountHome === undefined && localMatches) return "Remove-Item Env:COTAL_HOME";
  const steps: string[] = [];
  if (accountLocal !== undefined && !localMatches) steps.push(`$env:LOCALAPPDATA = ${powershellLiteral(accountLocal)}`);
  if (accountHome !== undefined) steps.push(`$env:COTAL_HOME = ${powershellLiteral(accountHome)}`);
  else if (env.COTAL_HOME) steps.push("Remove-Item Env:COTAL_HOME");
  steps.push("cotal daemon install");
  return steps.join("; ");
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
