import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** The packages the Claude desktop app is published as on Windows. */
const PACKAGES = ["Claude_pzs8sxrjxfjjc", "AnthropicPBC.Claude_fnn82j28hfe8t"];

/** The folder a variable names, when it says where it is by itself. A relative one would make setup run a program from the folder it was
 *  started in. Node calls `\\apps` absolute on Windows too, but that is a folder on the drive the process happens to run on. */
const full = (path: string | undefined) =>
  path && (process.platform === "win32" ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/])/i.test(path) : isAbsolute(path)) ? path : undefined;

/** The Claude Code programs that the Claude desktop app keeps for itself: the copies it marked as complete first, and of those the newest
 *  first. For agents, `claudeAppCopy` of `@cotal-ai/workspace` looks in the same folders. A connector can't import that package, so
 *  `app-copy.smoke.ts` holds both to the same program. */
export function claudeAppPrograms(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const home = full(env.HOME || homedir()), local = full(env.LOCALAPPDATA), roaming = full(env.APPDATA);
  const config = full(env.XDG_CONFIG_HOME) ?? (home && join(home, ".config"));
  const folders = platform === "darwin" ? home ? [join(home, "Library", "Application Support", "Claude")] : []
    : platform === "linux" ? config ? [join(config, "Claude")] : []
    : platform === "win32" ? [
      ...(local ? [...PACKAGES.map((name) => join(local, "Claude-Data", name.toLowerCase())), join(local, "Claude-Data")] : []),
      ...(roaming ? [join(roaming, "Claude")] : []),
      ...(local ? PACKAGES.map((name) => join(local, "Packages", name, "LocalCache", "Roaming", "Claude")) : []),
    ] : [];
  const within = (folder: string) => readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => ({ name, path: join(folder, name) }));
  const programs = platform === "win32" ? [["claude.exe"]] : platform === "darwin" ? [["claude.app", "Contents", "MacOS", "claude"], ["claude"]] : [["claude"]];
  return folders.map((folder) => join(folder, "claude-code")).filter(existsSync).flatMap(within)
    .filter(({ name }) => /^\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))
    .flatMap(({ path }) => within(path).sort((a, b) => a.name.localeCompare(b.name)))
    .map(({ path }) => ({ path, complete: existsSync(join(path, ".verified")) }))
    .sort((a, b) => Number(b.complete) - Number(a.complete))
    .flatMap(({ path }) => programs.map((program) => join(path, ...program)))
    .filter(existsSync);
}
