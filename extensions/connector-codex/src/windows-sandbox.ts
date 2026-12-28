import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { parse } from "toml";
import { hardenPrivate } from "@cotal-ai/core";
import { operatorCodexHome } from "./sign-in-link.js";

export const WINDOWS_SANDBOX = "windows.sandbox";
export const WINDOWS_TABLE = "windows";
export const WINDOWS_LAUNCH_CHECKED = "COTAL_CODEX_WINDOWS_CHECKED";
export const WINDOWS_POLICY_REFUSAL = "Your organization's Codex policy does not allow this Windows sandbox. Ask your administrator which sandbox to use.";
export const WINDOWS_CHOICE_REFUSAL = "On Windows, Cotal takes only the name of a Codex sandbox: --opt windows.sandbox=<mode>.";
export const WINDOWS_HOME_REFUSAL = "Cotal's default Codex sandbox can't run commands in your home folder or a drive root on Windows. Start the agent in a project folder or choose a sandbox with --opt windows.sandbox=<mode>.";

type Overrides = readonly (readonly [string, string])[];

export interface WindowsLaunch {
  platform: NodeJS.Platform;
  home: string;
  /** The person's own Codex folder, whose choice of a backend is used. */
  codexHome: string;
  cwd: string;
  realpath: (path: string) => string;
  fullAccess?: true;
}

export function windowsLaunch(cwd: string, fullAccess?: true): WindowsLaunch {
  return { platform: process.platform, home: homedir(), codexHome: operatorCodexHome(), cwd, realpath: realpathSync.native, fullAccess };
}

const modes = new Set(["unelevated", "elevated", "mxc"]);

function preferredMode(codexHome: string): string | undefined {
  try {
    const value: unknown = parse(readFileSync(join(codexHome, "config.toml"), "utf8")).windows?.sandbox;
    return typeof value === "string" && modes.has(value) ? value : undefined;
  } catch { return undefined; } // An unreadable or malformed preference has no selection.
}

function canonicalWindowsPath(path: string): string {
  return win32.normalize(path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\(?=[A-Z]:)/i, ""))
    .replace(/\\+$/, "").toLowerCase();
}

/** Treat aliases like the directory they actually name. Refuse when either identity cannot be read. */
function requireProjectFolder(launch: WindowsLaunch): void {
  let cwd: string, home: string;
  try {
    cwd = canonicalWindowsPath(launch.realpath(launch.cwd));
    home = canonicalWindowsPath(launch.realpath(launch.home));
  } catch { throw new Error("Cotal couldn't confirm the Codex working folder on Windows. Start the agent in a project folder."); }
  if (cwd === home || cwd === canonicalWindowsPath(win32.parse(cwd + "\\").root)) throw new Error(WINDOWS_HOME_REFUSAL);
}

/** Whether this launch runs commands in a Windows sandbox without anybody to ask. */
export function usesWindowsSandboxDefault(overrides: Overrides, launch: WindowsLaunch): boolean {
  const sandbox = overrides.find(([key]) => key === "sandbox_mode")?.[1].trim().replace(/^(['"])(.*)\1$/, "$2") ?? "workspace-write";
  const approval = overrides.find(([key]) => key === "approval_policy")?.[1];
  return launch.platform === "win32" && !launch.fullAccess && ["workspace-write", "read-only"].includes(sandbox)
    && (approval === undefined || /^(['"]?)never\1$/.test(approval.trim()));
}

/** The backend to add when this launch names none: the one in the person's own Codex settings, else `unelevated`. Either way the seat gets the
 *  same limits, because those settings name a backend and not what an agent of Cotal may write. */
export function windowsSandboxDefault(overrides: Overrides, launch: WindowsLaunch): string | undefined {
  if (!usesWindowsSandboxDefault(overrides, launch) || selectedWindowsSandbox(overrides) !== undefined) return;
  requireProjectFolder(launch);
  return preferredMode(launch.codexHome) ?? "unelevated";
}

/** Limit a backend this launch did not name to the seat's working folder. */
export function restrictDefaultWindowsRoots(overrides: [string, string][]): boolean {
  if (overrides.some(([name]) => name === "default_permissions" || name === "permissions" || name === "profile"))
    throw new Error("Choose windows.sandbox explicitly to use a custom Codex permissions profile on Windows.");
  const index = overrides.findIndex(([key]) => key === "sandbox_workspace_write");
  if (index < 0) return false;
  const value = parse(`sandbox_workspace_write = ${overrides[index]![1]}`).sandbox_workspace_write;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => key !== "network_access"))
    throw new Error("With the default Windows Codex sandbox, sandbox_workspace_write takes only network_access. Choose windows.sandbox explicitly to set anything else.");
  if (value.network_access !== undefined && typeof value.network_access !== "boolean")
    throw new Error("Codex sandbox_workspace_write.network_access must be a boolean.");
  const network = value.network_access ?? false;
  overrides[index] = ["sandbox_workspace_write", `{network_access=${network},writable_roots=[],exclude_tmpdir_env_var=false,exclude_slash_tmp=true}`];
  return true;
}

/** Use one private temp directory for both Codex's ACL calculation and its commands. TMPDIR, which Unix-style shells set, would name another. */
export function setWindowsSeatTemp(env: Record<string, string>, home: string): void {
  const tmp = join(home, "tmp");
  mkdirSync(tmp, { mode: 0o700, recursive: true });
  if (lstatSync(tmp).isSymbolicLink() || realpathSync.native(tmp) !== join(realpathSync.native(home), "tmp"))
    throw new Error("Codex's temporary directory must be inside its seat folder.");
  hardenPrivate(tmp, "dir");
  for (const key of Object.keys(env)) if (/^(temp|tmp|tmpdir)$/i.test(key)) delete env[key];
  Object.assign(env, { TEMP: tmp, TMP: tmp });
}

/** The backend this launch names. Only a plain name is taken, alone or as the one entry of `windows`: from anything else Cotal could read another
 *  backend than Codex does, and ask the organization's policy about the wrong one. A name that Codex doesn't know is returned too, for that question. */
export function selectedWindowsSandbox(overrides: Overrides): string | undefined {
  const [named, second] = overrides.filter(([key]) => key === WINDOWS_SANDBOX || key === WINDOWS_TABLE);
  if (!named) return;
  const name = (named[0] === WINDOWS_SANDBOX ? /^ *(["']?)([\w-]+)\1 *$/ : /^ *\{ *sandbox *= *(["'])([\w-]+)\1 *\} *$/).exec(named[1])?.[2];
  if (second || name === undefined) throw new Error(WINDOWS_CHOICE_REFUSAL);
  return name;
}

export function windowsSandboxPolicyRefusal(answer: unknown, backend: string): string | undefined {
  if (!answer || typeof answer !== "object" || !("requirements" in answer)) return;
  const requirements = answer.requirements;
  if (requirements === null) return;
  if (!requirements || typeof requirements !== "object") return;
  const allowed = "allowedWindowsSandboxImplementations" in requirements ? requirements.allowedWindowsSandboxImplementations : undefined;
  if (Array.isArray(allowed) && allowed.every(mode => typeof mode === "string") && !allowed.includes(backend)) return WINDOWS_POLICY_REFUSAL;
  if ("allowLocal" in requirements && requirements.allowLocal === false) return WINDOWS_POLICY_REFUSAL;
}
