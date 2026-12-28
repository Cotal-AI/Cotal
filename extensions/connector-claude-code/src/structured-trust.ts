/**
 * Whether the person accepted a folder in Claude Code. `claude -p` shows no trust dialog and runs a folder's
 * hooks and MCP servers at once, so a structured launch reads Claude Code's own record first, and leaves the
 * folder's settings out where that has no yes. It never writes one.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { record } from "./structured-transport.js";

const MAX_CONFIG_BYTES = 8 * 1024 * 1024;
const MAX_GIT_FILE_BYTES = 4096;
const GIT_MS = 2_000;
/** Starts with its drive or a share. Any other path would be completed from this process's own folder or drive. */
const FULL_WINDOWS_PATH = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/])/i;

/** `accepted`: the person said yes in Claude Code, to this folder or to the repository it is in. `unanswered`: Claude Code's record
 *  has no yes for it. An entry that says false is not a no either: Claude Code also writes it for a folder it never asked about.
 *  `unreadable`: the record could not be read, so nothing is known. */
export type FolderTrust = "accepted" | "unanswered" | "unreadable";

/** A variable as Claude Code finds it in the environment its seat starts with. Windows does not tell upper from lower case. */
function variable(env: Record<string, string>, name: string): string | undefined {
  return process.platform === "win32" ? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1] : env[name];
}

/** A path that names one place whatever folder or drive this process is in. */
function isFull(path: string): boolean {
  return process.platform === "win32" ? FULL_WINDOWS_PATH.test(path) : isAbsolute(path);
}

/** The folder of the `.claude.json` Claude Code reads in its seat. Undefined where it is named without its full path: Claude Code
 *  completes that from the seat's folder, and Cotal checks trust from another one. An empty CLAUDE_CONFIG_DIR counts as none. */
export function claudeProfile(env: Record<string, string>): string | undefined {
  const dir = variable(env, "CLAUDE_CONFIG_DIR") || (variable(env, process.platform === "win32" ? "USERPROFILE" : "HOME") ?? homedir());
  return isFull(dir) ? dir : undefined;
}

/** Read only the onboarding decision from the profile the launch uses. */
export function claudeOnboarding(env: Record<string, string>): "open" | "done" | undefined {
  const profile = claudeProfile(env);
  if (profile === undefined) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(join(profile, ".claude.json"), "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return undefined;
    const config = record(JSON.parse(readFileSync(fd, "utf8")));
    if (!config) return undefined;
    const completed = config.hasCompletedOnboarding;
    return completed === true ? "done" : completed === false || completed === undefined ? "open" : undefined;
  } catch (error) {
    return fd === undefined && (error as NodeJS.ErrnoException).code === "ENOENT" ? "open" : undefined;
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** The folders the person accepted. None where Claude Code has no record yet, undefined where it cannot be read. */
function acceptedPaths(env: Record<string, string>): string[] | undefined {
  const profile = claudeProfile(env);
  if (profile === undefined) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(join(profile, ".claude.json"), "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return undefined;
    const config = record(JSON.parse(readFileSync(fd, "utf8")));
    if (!config || (config.projects !== undefined && !record(config.projects))) return undefined;
    return Object.entries(record(config.projects) ?? {}).filter(([, project]) => record(project)?.hasTrustDialogAccepted === true).map(([path]) => path);
  } catch (error) {
    return fd === undefined && (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** Whether a recorded path is this folder. On Windows Claude Code records forward slashes, and the letter
 *  case can differ, so a path that reads the same is checked on disk. */
function isFolder(recorded: string, folder: string): boolean {
  if (process.platform !== "win32") return recorded === folder;
  if (!FULL_WINDOWS_PATH.test(recorded) || resolve(recorded).toLowerCase() !== folder.toLowerCase()) return false;
  try { return realpathSync.native(recorded) === folder; } catch { return false; }
}

/** The checkout `folder` is in, and the main checkout of the repository its `.git` names. That is only a claim, because any folder can
 *  bring such a file. A repository inside another one and a submodule have their own answer in Claude Code, so the nearest one counts. */
function claimedCheckout(folder: string): { readonly top: string; readonly main: string } | undefined {
  for (let top = folder; ; top = dirname(top)) {
    const git = join(top, ".git"), stat = statSync(git, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return { top, main: top };
    if (stat) {
      const main = stat.isFile() && stat.size <= MAX_GIT_FILE_BYTES ? /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/][^\\/\r\n]+\s*$/.exec(readFileSync(git, "utf8"))?.[1] : undefined;
      return main ? { top, main: realpathSync.native(resolve(top, main)) } : undefined;
    }
    if (dirname(top) === top) return undefined;
  }
}

/** Whether Git counts `top` among the checkouts of the repository at `main`. Git runs only there, in a checkout the person accepted. The
 *  program comes from a full PATH entry, and no variable of this process points it at another repository. */
function listsCheckout(main: string, top: string, env: Record<string, string>): boolean {
  const name = process.platform === "win32" ? "git.exe" : "git";
  const program = (variable(env, "PATH") ?? "").split(delimiter).filter(isFull).map((dir) => join(dir, name)).find((file) => existsSync(file));
  if (!program) return false;
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  const { status, stdout } = spawnSync(program, ["-C", main, "worktree", "list", "--porcelain", "-z"],
    { cwd: dirname(program), env: clean, encoding: "utf8", timeout: GIT_MS, maxBuffer: MAX_CONFIG_BYTES, windowsHide: true });
  if (status !== 0) return false;
  const checkouts = stdout.split("\0").filter((line) => line.startsWith("worktree ")).flatMap((line) => {
    try { return [realpathSync.native(line.slice("worktree ".length))]; } catch { return []; }
  });
  return checkouts[0] === main && checkouts.includes(top);
}

/** Claude Code keeps one answer for a whole repository, at its main checkout, and it counts for the worktrees too. */
function inAcceptedRepository(folder: string, accepted: (path: string) => boolean, env: Record<string, string>): boolean {
  try {
    const claimed = claimedCheckout(folder);
    return claimed !== undefined && accepted(claimed.main) && listsCheckout(claimed.main, claimed.top, env);
  } catch { return false; }
}

/** Whether one settings file forbids something, has Claude Code ask first, has a hook that decides about tools or sets the sandbox. For Full
 *  access any hook counts, since most of them can stop a tool or a turn. A file that cannot be read may do any of these. */
function restricts(file: string, anyHook: boolean): boolean {
  try {
    if (statSync(file).size > MAX_CONFIG_BYTES) return true;
    const settings = record(JSON.parse(readFileSync(file, "utf8"))), rules = record(settings?.permissions), hooks = record(settings?.hooks);
    if (!settings || (settings.permissions !== undefined && !rules) || (settings.hooks !== undefined && !hooks)) return true;
    // Its other values count beside `enabled: false` too: the person's or the organization's settings can turn the sandbox on.
    const sandbox = settings.sandbox === undefined ? {} : record(settings.sandbox);
    if (!sandbox || Object.entries(sandbox).some(([key, value]) => key !== "enabled" || value !== false)) return true;
    return rules?.disableBypassPermissionsMode !== undefined || [rules?.deny, rules?.ask, ...(anyHook ? Object.values(hooks ?? {}) : [hooks?.PreToolUse, hooks?.PermissionRequest])].some((list) => list !== undefined && !(Array.isArray(list) && list.length === 0));
  } catch (error) { return !["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code)); }
}

/** The one place a path names on disk, through links and in the letter case the disk has. A path that isn't there names itself. */
function onDisk(path: string): string {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

/** Whether the folder brings limits of its own for what an agent may do, there or higher up in its checkout. A seat that starts without
 *  the folder's settings leaves them out. The person's own settings file is never among them, because every seat has that one. A
 *  `settings.local.json` beside it is no such file: Claude Code reads it only for that folder. */
export function folderRestricts(cwd: string, env: Record<string, string>, anyHook: boolean): boolean {
  const own = onDisk(join(variable(env, "CLAUDE_CONFIG_DIR") || join(variable(env, process.platform === "win32" ? "USERPROFILE" : "HOME") ?? homedir(), ".claude"), "settings.json"));
  const upward = (dir: string): string[] => dirname(dir) === dir ? [dir] : [dir, ...upward(dirname(dir))];
  const folders = upward(realpathSync.native(cwd)), top = folders.findIndex((dir) => existsSync(join(dir, ".git")));
  return folders.slice(0, Math.max(top, 0) + 1).flatMap((dir) => ["settings.json", "settings.local.json"].map((name) => join(dir, ".claude", name)))
    .some((file) => onDisk(file) !== own && restricts(file, anyHook));
}

export function folderTrust(cwd: string, env: Record<string, string>): FolderTrust {
  const folder = realpathSync.native(cwd), paths = acceptedPaths(env);
  if (!paths) return "unreadable";
  const accepted = (path: string): boolean => paths.some((recorded) => isFolder(recorded, path));
  return accepted(folder) || inAcceptedRepository(folder, accepted, env) ? "accepted" : "unanswered";
}
