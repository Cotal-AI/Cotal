/**
 * Whether the person accepted a folder in Claude Code. `claude -p` shows no trust dialog and runs a folder's
 * hooks and MCP servers at once, so a structured launch reads Claude Code's own record first. It never writes one.
 */
import { closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { record } from "./structured-transport.js";

const MAX_CONFIG_BYTES = 8 * 1024 * 1024;
/** Starts with its drive or a share. Any other path would be completed from this process's own folder or drive. */
const FULL_WINDOWS_PATH = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/])/i;

export interface FolderTrust {
  /** Only `trusted`, the person's answer for this folder itself, starts a seat. `unknown`: the record could not be read. */
  readonly state: "trusted" | "untrusted" | "unknown";
  /** The other folder whose answer Claude Code uses here, so it does not ask in this one. It is for the refusal's words only. */
  readonly answeredAt?: { readonly folder: string; readonly accepted: boolean };
}

/** A variable as Claude Code finds it in the environment its seat starts with. Windows does not tell upper from lower case. */
function variable(env: Record<string, string>, name: string): string | undefined {
  return process.platform === "win32" ? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1] : env[name];
}

/** The folder of the `.claude.json` Claude Code reads in its seat. Undefined where it is named without its full path: Claude Code
 *  completes that from the seat's folder, and Cotal checks trust from another one. An empty CLAUDE_CONFIG_DIR counts as none. */
export function claudeProfile(env: Record<string, string>): string | undefined {
  const dir = variable(env, "CLAUDE_CONFIG_DIR") || (variable(env, process.platform === "win32" ? "USERPROFILE" : "HOME") ?? homedir());
  return (process.platform === "win32" ? FULL_WINDOWS_PATH.test(dir) : isAbsolute(dir)) ? dir : undefined;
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

/** The repository that starts at `dir`, by the folder Claude Code names it: a worktree goes by its main checkout. */
function repositoryAt(dir: string): string | undefined {
  try {
    const git = join(dir, ".git"), stat = statSync(git);
    if (stat.isDirectory()) return dir;
    if (!stat.isFile() || stat.size > 4096) return undefined;
    const main = /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/][^\\/\r\n]+\s*$/.exec(readFileSync(git, "utf8"))?.[1];
    return main ? realpathSync.native(resolve(dir, main)) : dir;
  } catch { return undefined; }
}

/** The folder Claude Code asks for in one that has no answer of its own: it keeps one for a repository, and outside
 *  a repository an accepted folder covers those inside it. */
function answerFolder(folder: string, accepted: (path: string) => boolean): string {
  let around: string | undefined;
  for (let dir = folder; ; dir = dirname(dir)) {
    const repository = repositoryAt(dir);
    if (repository) return repository;
    if (accepted(dir)) around ??= dir;
    if (dirname(dir) === dir) return around ?? folder;
  }
}

export function folderTrust(cwd: string, env: Record<string, string>): FolderTrust {
  const folder = realpathSync.native(cwd), paths = acceptedPaths(env);
  if (!paths) return { state: "unknown" };
  const accepted = (path: string): boolean => paths.some((recorded) => isFolder(recorded, path));
  if (accepted(folder)) return { state: "trusted" };
  const at = answerFolder(folder, accepted);
  return { state: "untrusted", ...(at === folder ? {} : { answeredAt: { folder: at, accepted: accepted(at) } }) };
}
