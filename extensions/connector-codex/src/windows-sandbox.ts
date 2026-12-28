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
export const WINDOWS_HOME_REFUSAL = "Cotal's default Codex sandbox can't run commands in your home folder or a drive root on Windows. Start the agent in a project folder or choose a sandbox with --opt windows.sandbox=<mode>.";

type Overrides = readonly (readonly [string, string])[];

export interface WindowsLaunch {
  platform: NodeJS.Platform;
  home: string;
  /** The person's own Codex folder, whose choice of a sandbox stands. */
  codexHome: string;
  cwd: string;
  realpath: (path: string) => string;
  fullAccess?: true;
}

export function windowsLaunch(cwd: string, fullAccess?: true): WindowsLaunch {
  return { platform: process.platform, home: homedir(), codexHome: operatorCodexHome(), cwd, realpath: realpathSync.native, fullAccess };
}

const modes = new Set(["unelevated", "elevated", "mxc"]);

function parsedMode(text: string | undefined, table: boolean): string | undefined {
  if (text === undefined) return;
  try {
    const config = parse(table ? `windows = ${text}` : text);
    const value: unknown = config.windows?.sandbox;
    if (typeof value === "string" && modes.has(value)) return value;
  } catch { /* An unreadable or malformed preference has no selection. */ }
}

function preferredMode(codexHome: string): string | undefined {
  try { return parsedMode(readFileSync(join(codexHome, "config.toml"), "utf8"), false); }
  catch { return undefined; }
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

/** The backend to add, if an eligible launch has not supplied one. */
export function usesWindowsSandboxDefault(overrides: Overrides, launch: WindowsLaunch): boolean {
  const sandbox = overrides.find(([key]) => key === "sandbox_mode")?.[1].trim().replace(/^(['"])(.*)\1$/, "$2") ?? "workspace-write";
  const approval = overrides.find(([key]) => key === "approval_policy")?.[1];
  return launch.platform === "win32" && !launch.fullAccess && ["workspace-write", "read-only"].includes(sandbox)
    && (approval === undefined || /^(['"]?)never\1$/.test(approval.trim()));
}

export function windowsSandboxDefault(overrides: Overrides, launch: WindowsLaunch): { backend: string; defaulted: boolean } | undefined {
  if (!usesWindowsSandboxDefault(overrides, launch)) return;
  if (overrides.some(([key]) => key === WINDOWS_SANDBOX)) return;
  const table = overrides.find(([key]) => key === WINDOWS_TABLE)?.[1];
  if (table !== undefined) {
    const config = parse(`windows = ${table}`);
    if (!config.windows || typeof config.windows !== "object" || Array.isArray(config.windows))
      throw new Error("Codex launch option windows must be a TOML table.");
    if (Object.hasOwn(config.windows, "sandbox")) return;
  }
  const preferred = preferredMode(launch.codexHome);
  if (preferred !== undefined) return { backend: preferred, defaulted: false };
  requireProjectFolder(launch);
  return { backend: "unelevated", defaulted: true };
}

/** Limit an automatically selected workspace-write backend to the seat's working folder. */
export function restrictDefaultWindowsRoots(overrides: [string, string][]): boolean {
  if (overrides.some(([name]) => name === "default_permissions" || name === "permissions" || name === "profile"))
    throw new Error("Choose windows.sandbox explicitly to use a custom Codex permissions profile on Windows.");
  const index = overrides.findIndex(([key]) => key === "sandbox_workspace_write");
  if (index < 0) return false;
  const value = parse(`sandbox_workspace_write = ${overrides[index]![1]}`).sandbox_workspace_write;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || (value.writable_roots !== undefined && (!Array.isArray(value.writable_roots) || value.writable_roots.length !== 0)))
    throw new Error("The default Windows Codex sandbox only supports the working folder. Choose windows.sandbox explicitly to use additional writable roots.");
  if (value.network_access !== undefined && typeof value.network_access !== "boolean")
    throw new Error("Codex sandbox_workspace_write.network_access must be a boolean.");
  const network = value.network_access ?? false;
  overrides[index] = ["sandbox_workspace_write", `{network_access=${network},writable_roots=[],exclude_tmpdir_env_var=false,exclude_slash_tmp=true}`];
  return true;
}

/** Use one private temp directory for both Codex's ACL calculation and its commands. */
export function setWindowsSeatTemp(env: Record<string, string>, home: string): void {
  const tmp = join(home, "tmp");
  mkdirSync(tmp, { mode: 0o700, recursive: true });
  if (lstatSync(tmp).isSymbolicLink() || realpathSync.native(tmp) !== join(realpathSync.native(home), "tmp"))
    throw new Error("Codex's temporary directory must be inside its seat folder.");
  hardenPrivate(tmp, "dir");
  for (const key of Object.keys(env)) if (/^(temp|tmp)$/i.test(key)) delete env[key];
  Object.assign(env, { TEMP: tmp, TMP: tmp });
}

/** Read the selected backend from Cotal's CLI overrides without retaining other settings. */
export function selectedWindowsSandbox(overrides: Overrides): string | undefined {
  const direct = overrides.find(([key]) => key === WINDOWS_SANDBOX)?.[1];
  if (direct !== undefined) return direct.trim().replace(/^(['"])(.*)\1$/, "$2");
  return parsedMode(overrides.find(([key]) => key === WINDOWS_TABLE)?.[1], true);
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
