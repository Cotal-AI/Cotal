import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { executablesOnPath, resolveOnPath } from "./bin-path.js";
import { OFFICIAL_CONNECTORS } from "./official-connectors.js";

/** The desktop apps that bring an agent's command with them, by the name a person knows them by. */
export type AgentDesktopApp = "Claude" | "ChatGPT";

/** A connector and the installed package it comes from, when it comes from one. */
export interface ConnectorSource { readonly name: string; readonly pkg?: string }

/** The program one of a connector's commands runs. */
export interface AgentProgram {
  readonly executable: string;
  /** The command is not installed by itself, and this is the copy inside the maker's desktop app. That app replaces it when it
   *  updates, so its path is looked up for each start. */
  readonly desktopApp?: AgentDesktopApp;
}

/** What a look for a command found. */
export interface AgentProgramSearch {
  readonly program?: AgentProgram;
  /** Why the desktop app's copies could not be looked at. One may be there, so nothing may say that the command is absent. */
  readonly unread?: string;
}

/** Something in a desktop app's folder that could not be read. It ends the search. */
class Unread extends Error {}

/** `read(path)`, or `otherwise` where nothing is there. */
function reading<T>(path: string, read: (path: string) => T, otherwise: T): T {
  try { return read(path); }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return otherwise;
    throw new Unread(`${path} can't be read (${code})`);
  }
}
const names = (folder: string): string[] => reading(folder, path => readdirSync(path), []);
const isFile = (path: string): boolean => reading(path, file => statSync(file).isFile(), false);

function runnable(path: string): boolean {
  if (!isFile(path)) return false;
  try { accessSync(path, constants.X_OK); return true; }
  catch { return false; }
}

/** Whether `file` is in `folder`, whatever links lead to either of them. */
function within(file: string, folder: string): boolean {
  const real = (path: string) => { const found = realpathSync.native(path); return process.platform === "win32" ? found.toLowerCase() : found; };
  try { return real(file).startsWith(real(folder) + sep); }
  catch { return false; }
}

/** The packages Claude's app is published as on Windows. */
const CLAUDE_PACKAGES = ["Claude_pzs8sxrjxfjjc", "AnthropicPBC.Claude_fnn82j28hfe8t"];

/** The folders Claude's app may keep its Claude Code in. On Windows a packaged app had its own copy of %APPDATA%, and moved from
 *  there to Claude-Data. */
function claudeStores(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const home = env.HOME || homedir(), { APPDATA: roaming, LOCALAPPDATA: local } = env;
  const data = platform === "darwin" ? [join(home, "Library", "Application Support", "Claude")]
    : platform === "linux" ? [join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude")]
    : platform === "win32" ? [
      ...(local ? [...CLAUDE_PACKAGES.map(name => join(local, "Claude-Data", name.toLowerCase())), join(local, "Claude-Data")] : []),
      ...(roaming ? [join(roaming, "Claude")] : []),
      ...(local ? CLAUDE_PACKAGES.map(name => join(local, "Packages", name, "LocalCache", "Roaming", "Claude")) : []),
    ] : [];
  return data.map(folder => join(folder, "claude-code"));
}

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
const newer = (a: readonly number[], b: readonly number[]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;

/** The newest complete copy of Claude Code that Claude's app keeps. This is the one place that says what that is:
 *  - The app downloads a whole Claude Code when its Code tab is first used, to claude-code/<version>/<name> in its data folder.
 *  - A copy is complete when the app has marked it with a `.verified` file, and it holds a program that can run and lies in the
 *    app's own folder, whatever links are in it. A copy that is not complete is passed over, as while a download runs.
 *  - The newest is the one with the highest version number.
 *  - What can't be read ends the search with that reason, because a newer copy may be there. An older one is never taken for it. */
function claudeCopy(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const programs = platform === "win32" ? [["claude.exe"]] : platform === "darwin" ? [["claude.app", "Contents", "MacOS", "claude"], ["claude"]] : [["claude"]];
  const releases = claudeStores(env, platform).flatMap(store => names(store).flatMap(name => {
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

/** Where the ChatGPT app is installed for everyone, and the Codex it brings along. Its installer puts a whole app there, so a Codex
 *  that can run is a complete one. On Windows it is not looked for yet. */
const CHATGPT: Partial<Record<NodeJS.Platform, { readonly folder: string; readonly codex: string }>> = {
  darwin: { folder: "Applications/ChatGPT.app", codex: "Contents/Resources/codex-cli/bin/codex" },
  linux: { folder: "usr/lib/chatgpt", codex: "resources/codex" },
};

/** The maker's desktop app for `command`: the folders of its own that its copies lie in, and the look for the one that would run. */
function desktopApp(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, root: string): { name: AgentDesktopApp; folders: readonly string[]; copy(): string | undefined } | undefined {
  if (command === "claude") return { name: "Claude", folders: claudeStores(env, platform), copy: () => claudeCopy(env, platform) };
  const chatgpt = command === "codex" ? CHATGPT[platform] : undefined;
  if (!chatgpt) return undefined;
  const folder = join(root, chatgpt.folder), codex = join(folder, chatgpt.codex);
  return { name: "ChatGPT", folders: [folder], copy: () => runnable(codex) && within(codex, folder) ? codex : undefined };
}

/** The copy of `command` in its maker's desktop app that would run, whether or not the command is installed too. Here and below,
 *  `root` stands in for the system's own root folder in a test. */
export function desktopAppProgram(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, root = "/"): AgentProgramSearch {
  const app = desktopApp(command, env, platform, root);
  if (!app) return {};
  try {
    const executable = app.copy();
    return executable ? { program: { executable, desktopApp: app.name } } : {};
  } catch (error) {
    if (!(error instanceof Unread)) throw error;
    return { unread: `Cotal can't tell whether the ${app.name} app brings ${command}: ${error.message}` };
  }
}

/** Whether a connector may run the copy of `command` in its maker's desktop app. Only Cotal's own connector for that command may:
 *  another package's connector runs what PATH finds. The background service, the Manager and the terminal all ask here. */
function mayUseDesktopApp({ name, pkg }: ConnectorSource, command: string): boolean {
  return name === command && pkg !== undefined && Object.hasOwn(OFFICIAL_CONNECTORS, name) && OFFICIAL_CONNECTORS[name] === pkg;
}

/** Whether `file`, which PATH found for `command`, is really one of the desktop app's copies. A link to one is no installed command:
 *  the app takes the copy away when it updates. */
export function inDesktopApp(connector: ConnectorSource, command: string, file: string, env: NodeJS.ProcessEnv = process.env, root = "/"): boolean {
  return mayUseDesktopApp(connector, command) && !!desktopApp(command, env, process.platform, root)?.folders.some(folder => within(file, folder));
}

/** The program that `connector` runs for `command` here: the first installed command on PATH, or without one the copy inside the
 *  maker's desktop app. The app's folder is searched here only. It goes into no PATH, neither an agent's nor the service's. A Codex
 *  named by COTAL_CODEX_BIN is run instead of the app's, so the app's does not count then. */
export function findAgentProgram(connector: ConnectorSource, command: string, env: NodeJS.ProcessEnv = process.env, root = "/"): AgentProgramSearch {
  for (const executable of executablesOnPath(command, env)) if (!inDesktopApp(connector, command, executable, env, root)) return { program: { executable } };
  return mayUseDesktopApp(connector, command) && !(command === "codex" && env.COTAL_CODEX_BIN?.trim()) ? desktopAppProgram(command, env, process.platform, root) : {};
}

/** The connector input that names a connector's own program, where its command alone would start another one or none. */
export function agentProgramInput(connector: ConnectorSource, env: NodeJS.ProcessEnv = process.env): { readonly resolvedBinaries?: Readonly<Record<string, string>> } {
  const { program } = findAgentProgram(connector, connector.name, env);
  return program && (program.desktopApp || program.executable !== resolveOnPath(connector.name, env)) ? { resolvedBinaries: { [connector.name]: program.executable } } : {};
}
