import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { envGet, fullWindowsPath } from "./bin-path.js";
import { OFFICIAL_CONNECTORS } from "./official-connectors.js";

/** What Cotal finds of the Claude Code that the Claude desktop app keeps for itself. Nothing in it: there is none. */
export interface ClaudeAppCopy {
  /** Its program. The app puts a new copy in another folder when it updates, so this path is looked up for each start and never kept. */
  readonly executable?: string;
  /** What could not be read, so that Cotal can't tell whether there is a copy: `<path> can't be read (<code>)`. */
  readonly unread?: string;
}

/** Something in the app's folder that could not be read. It ends the search. */
class Unread extends Error {}

/** `read(path)`, or `otherwise` where nothing is there or the read fails with `also`. */
function reading<T>(path: string, read: (path: string) => T, otherwise: T, also?: string): T {
  try { return read(path); }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR" || code !== undefined && code === also) return otherwise;
    throw new Unread(`${path} can't be read (${code ?? "unknown error"})`);
  }
}
const names = (folder: string): string[] => reading<string[]>(folder, path => readdirSync(path), []);
const isFile = (path: string): boolean => reading(path, file => statSync(file).isFile(), false);
/** EACCES on a file that could be looked at says that this account may not run it. */
const runnable = (path: string): boolean => isFile(path) && reading(path, file => { accessSync(file, constants.X_OK); return true; }, false, "EACCES");

/** Whether `file` is in `folder`, whatever links lead to either of them. */
function within(file: string, folder: string): boolean {
  const [program, store] = [file, folder].map(path => reading<string | undefined>(path, found => realpathSync.native(found), undefined))
    .map(path => process.platform === "win32" ? path?.toLowerCase() : path);
  return program !== undefined && store !== undefined && program.startsWith(store + sep);
}

/** The packages the app is published as on Windows. */
const PACKAGES = ["Claude_pzs8sxrjxfjjc", "AnthropicPBC.Claude_fnn82j28hfe8t"];

/** The folders the app may keep its Claude Code in. On Windows a packaged app had its own copy of %APPDATA%, and moved from there to
 *  Claude-Data. A variable that holds a path relative to a folder or a drive names no folder of the app's. */
function stores(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const absolute = (path: string | undefined) => path && (process.platform === "win32" ? fullWindowsPath : isAbsolute)(path) ? path : undefined;
  const home = absolute(env.HOME || homedir()), roaming = absolute(envGet(env, "APPDATA")), local = absolute(envGet(env, "LOCALAPPDATA"));
  const config = absolute(env.XDG_CONFIG_HOME) ?? (home && join(home, ".config"));
  const data = platform === "darwin" ? home ? [join(home, "Library", "Application Support", "Claude")] : []
    : platform === "linux" ? config ? [join(config, "Claude")] : []
    : platform === "win32" ? [
      ...(local ? [...PACKAGES.map(name => join(local, "Claude-Data", name.toLowerCase())), join(local, "Claude-Data")] : []),
      ...(roaming ? [join(roaming, "Claude")] : []),
      ...(local ? PACKAGES.map(name => join(local, "Packages", name, "LocalCache", "Roaming", "Claude")) : []),
    ] : [];
  return data.map(folder => join(folder, "claude-code"));
}

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
const newer = (a: readonly number[], b: readonly number[]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;

/** The newest complete copy. This is the one place that says what that is:
 *  - The app downloads a whole Claude Code when its Code tab is first used, to claude-code/<version>/<name> in its data folder.
 *  - A copy is complete when the app has marked it with a `.verified` file, and it holds a program that can run and lies in the
 *    app's own folder, whatever links are in it. A copy that is not complete is passed over, as while a download runs.
 *  - The newest is the one with the highest version number.
 *  - What can't be read ends the search with that reason, because a newer copy may be there. An older one is never taken for it. */
function newestCopy(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const programs = platform === "win32" ? [["claude.exe"]] : platform === "darwin" ? [["claude.app", "Contents", "MacOS", "claude"], ["claude"]] : [["claude"]];
  const releases = stores(env, platform).flatMap(store => names(store).flatMap(name => {
    const release = RELEASE.exec(name)?.slice(1).map(Number);
    return release ? [{ store, release, folder: join(store, name) }] : [];
  })).sort((a, b) => newer(b.release, a.release));
  for (const { store, folder } of releases) {
    const complete = names(folder).map(name => join(folder, name)).filter(copy => isFile(join(copy, ".verified")));
    const found = complete.flatMap(copy => programs.map(program => join(copy, ...program))).find(path => runnable(path) && within(path, store));
    if (found) return found;
  }
  return undefined;
}

/** Whether `program`, which PATH found, is a copy of the Claude app's, as where a person linked to it. Agents run it like any installed
 *  command. Only the app changes it. `unread` is what kept Cotal from telling, so the program may be the app's. */
export function inClaudeApp(program: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean | { readonly unread: string } {
  let unread: string | undefined;
  for (const store of stores(env, platform)) {
    try { if (within(program, store)) return true; }
    catch (error) { if (!(error instanceof Unread)) throw error; unread ??= error.message; }
  }
  return unread === undefined ? false : { unread };
}

/** The Claude Code inside the Claude desktop app, for `command` of a connector whose PATH finds none: an installed command always comes
 *  first, and the caller looks for that. Only Cotal's own Claude connector may run the copy. Another package's connector of that name
 *  runs what PATH finds. The app's folder goes into no PATH, neither an agent's nor the service's. */
export function claudeAppCopy(connector: { readonly name: string; readonly pkg?: string }, command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): ClaudeAppCopy {
  if (command !== "claude" || connector.name !== "claude" || connector.pkg !== OFFICIAL_CONNECTORS.claude) return {};
  try {
    const executable = newestCopy(env, platform);
    return executable ? { executable } : {};
  } catch (error) {
    if (!(error instanceof Unread)) throw error;
    return { unread: error.message };
  }
}
