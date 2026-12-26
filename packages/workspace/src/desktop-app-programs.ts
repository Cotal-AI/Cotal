import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { resolveOnPath } from "./bin-path.js";
import { OFFICIAL_CONNECTORS } from "./official-connectors.js";

/** The desktop apps that bring an agent's command with them, by the name a person knows them by. */
export type AgentDesktopApp = "Claude" | "ChatGPT";

/** A connector and the installed package it comes from, when it comes from one. */
export interface ConnectorSource { readonly name: string; readonly pkg?: string }

/** The program one of a connector's commands runs. */
export interface AgentProgram {
  readonly executable: string;
  /** The command is not installed by itself, and this is the copy inside the maker's desktop app. That app replaces it when it
   *  updates, so its path is looked up for each start and never held on to. */
  readonly desktopApp?: AgentDesktopApp;
}

function runnable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
  catch { return false; }
}

function names(folder: string): string[] {
  try { return readdirSync(folder); }
  catch { return []; }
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

/** The folders of the complete copies that Claude's app keeps of one release. It downloads a whole Claude Code when its Code tab is
 *  first used, to a folder in claude-code/<version> in its data folder, and marks it with `.verified` once it is complete. Earlier
 *  versions of the app put it in the version's folder itself. */
const completeCopies = (release: string) => [...names(release).map(entry => join(release, entry)), release]
  .filter(copy => { try { return statSync(join(copy, ".verified")).isFile(); } catch { return false; } });

/** The newest of those copies with a program that can run. On macOS the program is an app of its own, and was a plain file before. */
function claudeCopy(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const programs = platform === "win32" ? [["claude.exe"]] : platform === "darwin" ? [["claude.app", "Contents", "MacOS", "claude"], ["claude"]] : [["claude"]];
  const found = claudeStores(env, platform).flatMap(store => names(store).flatMap(name => {
    const release = RELEASE.exec(name)?.slice(1).map(Number);
    return release ? completeCopies(join(store, name)).flatMap(copy => programs.map(program => ({ release, path: join(copy, ...program) }))) : [];
  }));
  return found.sort((a, b) => newer(b.release, a.release)).find(({ path }) => runnable(path))?.path;
}

/** Where the ChatGPT app is installed, and the Codex it brings along. On Windows it is not looked for yet. */
function chatgptFolders(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform === "darwin") return ["/Applications", join(env.HOME || homedir(), "Applications")].map(folder => join(folder, "ChatGPT.app"));
  return platform === "linux" ? ["/usr/lib/chatgpt"] : [];
}
const chatgptCodex = (platform: NodeJS.Platform) => platform === "darwin" ? ["Contents", "Resources", "codex-cli", "bin", "codex"] : ["resources", "codex"];

/** The complete copy of `command` that its maker's desktop app brings, whether or not the command is installed too. */
export function desktopAppProgram(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): AgentProgram | undefined {
  const claude = command === "claude" ? claudeCopy(env, platform) : undefined;
  if (claude) return { executable: claude, desktopApp: "Claude" };
  const codex = command === "codex" ? chatgptFolders(env, platform).map(folder => join(folder, ...chatgptCodex(platform))).find(runnable) : undefined;
  return codex ? { executable: codex, desktopApp: "ChatGPT" } : undefined;
}

/** Whether `file` is in `folder`, whatever links lead to either of them. */
function within(file: string, folder: string): boolean {
  const real = (path: string) => { const found = realpathSync.native(path); return process.platform === "win32" ? found.toLowerCase() : found; };
  try { return real(file).startsWith(real(folder) + sep); }
  catch { return false; }
}

/** Whether a connector may run the copy of `command` in its maker's desktop app. Only Cotal's own connector for that command may:
 *  another package's connector runs what PATH finds. The background service, the Manager and the terminal all ask here. */
export function mayUseDesktopApp({ name, pkg }: ConnectorSource, command: string): boolean {
  return name === command && pkg !== undefined && Object.hasOwn(OFFICIAL_CONNECTORS, name) && OFFICIAL_CONNECTORS[name] === pkg;
}

/** The program that `connector` runs for `command` here: the installed command that PATH finds first, or without one the complete
 *  copy inside the maker's desktop app. A PATH that leads into that app's own folder names no installed command. */
export function findAgentProgram(connector: ConnectorSource, command: string, env: NodeJS.ProcessEnv = process.env): AgentProgram | undefined {
  if (!mayUseDesktopApp(connector, command)) {
    const executable = resolveOnPath(command, env);
    return executable ? { executable } : undefined;
  }
  const apps = command === "claude" ? claudeStores(env, process.platform) : command === "codex" ? chatgptFolders(env, process.platform) : [];
  const path = env.PATH ?? Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "", one = { ...env };
  for (const dir of path.split(delimiter)) {
    one.PATH = dir;
    const executable = resolveOnPath(command, one);
    if (executable && !apps.some(folder => within(executable, folder))) return { executable };
  }
  return desktopAppProgram(command, env);
}

/** The connector input that names a connector's own program, where its command alone would start another one or none. */
export function agentProgramInput(connector: ConnectorSource, env: NodeJS.ProcessEnv = process.env): { readonly resolvedBinaries?: Readonly<Record<string, string>> } {
  const program = findAgentProgram(connector, connector.name, env);
  return program && program.executable !== resolveOnPath(connector.name, env) ? { resolvedBinaries: { [connector.name]: program.executable } } : {};
}
