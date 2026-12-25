/**
 * Whether the person accepted a folder in Claude Code. `claude -p` shows no trust dialog and runs a folder's
 * hooks and MCP servers at once, so a structured launch reads Claude Code's own record first. It never writes one.
 */
import { closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

/** The folders the person accepted. None where Claude Code has no record yet, undefined where it cannot be read. */
function acceptedPaths(env: Record<string, string>): string[] | undefined {
  let fd: number | undefined;
  try {
    const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) ?? homedir();
    fd = openSync(join(env.CLAUDE_CONFIG_DIR ?? home, ".claude.json"), "r");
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

/** Claude Code keeps one answer for a repository, and outside one an accepted folder covers those inside it. */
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
