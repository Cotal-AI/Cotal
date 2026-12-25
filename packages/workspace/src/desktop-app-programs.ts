import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveOnPath } from "./bin-path.js";
import { windowsCodexSelection } from "./codex-selection.js";
import { windowsPackageFolders } from "./win32-process.js";

/** The desktop apps that bring an agent's command with them, by the name a person knows them by. */
export type AgentDesktopApp = "Claude" | "ChatGPT";

/** The program an agent's command runs. */
export interface AgentProgram {
  readonly executable: string;
  /** The command is not installed by itself, and this is the copy inside the maker's desktop app. That app replaces it when it
   *  updates, so its path is looked up for each start and never held on to. */
  readonly desktopApp?: AgentDesktopApp;
  /** Cotal's own record chose this Codex on Windows, or the operator named it. It too can move between two starts. */
  readonly selected?: true;
  /** The recorded choice is a Codex that Cotal updated. */
  readonly updated?: true;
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

/** The folders Claude's app may keep its data in. On Windows a packaged app had its own copy of %APPDATA%, and moved from there to
 *  Claude-Data. */
function claudeData(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const home = env.HOME || homedir();
  if (platform === "darwin") return [join(home, "Library", "Application Support", "Claude")];
  if (platform === "linux") return [join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude")];
  if (platform !== "win32") return [];
  const { APPDATA: roaming, LOCALAPPDATA: local } = env;
  return [
    ...(local ? [...CLAUDE_PACKAGES.map(name => join(local, "Claude-Data", name.toLowerCase())), join(local, "Claude-Data")] : []),
    ...(roaming ? [join(roaming, "Claude")] : []),
    ...(local ? CLAUDE_PACKAGES.map(name => join(local, "Packages", name, "LocalCache", "Roaming", "Claude")) : []),
  ];
}

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
const newer = (a: readonly number[], b: readonly number[]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;

/** Claude's app downloads a whole Claude Code when its Code tab is first used, to claude-code/<version>/<checksum> in its data folder,
 *  and marks it with `.verified` once it is complete. Earlier versions of the app put it in the version's folder itself. */
function claudeCopy(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const program = platform === "win32" ? ["claude.exe"] : platform === "darwin" ? ["claude.app", "Contents", "MacOS", "claude"] : ["claude"];
  const found = claudeData(env, platform).map(data => join(data, "claude-code")).flatMap(store => names(store).flatMap(name => {
    const release = RELEASE.exec(name)?.slice(1).map(Number);
    if (!release) return [];
    const folder = join(store, name);
    return [...names(folder).filter(entry => /^[0-9a-f]{12}$/.test(entry)).map(entry => join(folder, entry)), folder]
      .filter(copy => { try { return statSync(join(copy, ".verified")).isFile(); } catch { return false; } })
      .map(copy => ({ release, path: join(copy, ...program) }));
  }));
  return found.sort((a, b) => newer(b.release, a.release)).find(({ path }) => runnable(path))?.path;
}

/** The ChatGPT app brings Codex along. */
function codexCopy(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const inside = platform === "darwin" ? ["/Applications", join(env.HOME || homedir(), "Applications")].map(folder => join(folder, "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex"))
    : platform === "linux" ? ["/usr/lib/chatgpt/resources/codex"]
    : platform === "win32" ? chatgptFolders().map(folder => join(folder, "app", "resources", "codex.exe"))
    : [];
  return inside.find(runnable);
}

/** Where Windows put the ChatGPT app for this account. Its folder can't be listed, so Windows is asked for it. */
function chatgptFolders(): readonly string[] {
  try { return windowsPackageFolders("OpenAI.Codex_2p2nqsd0c76g0"); }
  catch { return []; }
}

/** The copy of `command` that its maker's desktop app brings, whether or not the command is installed too. */
export function desktopAppProgram(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): AgentProgram | undefined {
  const [executable, desktopApp] = command === "claude" ? [claudeCopy(env, platform), "Claude"] as const
    : command === "codex" ? [codexCopy(env, platform), "ChatGPT"] as const : [];
  return executable && desktopApp ? { executable, desktopApp } : undefined;
}

/** The program `command` runs here: for Codex on Windows the one Cotal recorded, then the installed one on PATH, then the copy inside
 *  the maker's desktop app. A recorded Codex that is gone is not replaced by another one. */
export function findAgentProgram(command: string, env: NodeJS.ProcessEnv = process.env): AgentProgram | undefined {
  const selection = command === "codex" ? windowsCodexSelection(env) : undefined;
  const executable = resolveOnPath(selection?.executable ?? command, env);
  if (executable) return { executable, ...(selection ? { selected: true } : {}), ...(selection?.updated ? { updated: true } : {}) };
  return selection ? undefined : desktopAppProgram(command, env);
}

/** The connector input that names an agent's program, when the command alone would not start it. */
export function agentProgramInput(command: string, env: NodeJS.ProcessEnv = process.env): { resolvedBinaries?: Readonly<Record<string, string>> } {
  if (command !== "claude" && command !== "codex") return {};
  const program = findAgentProgram(command, env);
  return program?.selected || program?.desktopApp ? { resolvedBinaries: { [command]: program.executable } } : {};
}
