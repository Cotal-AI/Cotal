import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { codexProgram } from "./codex-program.js";

const desktopLocations: Partial<Record<NodeJS.Platform, readonly [root: string, engine: string]>> = {
  darwin: ["/Applications/ChatGPT.app", "Contents/Resources/codex-cli/bin/codex"],
  linux: ["/usr/lib/chatgpt", "resources/codex"],
};

export class SetupCodexMissing extends Error {
  constructor() {
    const desktop = supportsChatgptDesktop ? " or install the ChatGPT desktop app" : "";
    super(`Codex is unavailable. Install the Codex CLI and put \`codex\` on PATH${desktop}, then run \`cotal setup\` again.`);
  }
}

interface SetupCodex {
  readonly path: string;
  readonly source: "PATH" | "Cotal’s selected executable" | "ChatGPT desktop app";
}

function executable(path: string): boolean {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
  accessSync(path, constants.X_OK);
  return true;
}

export const supportsChatgptDesktop = Object.hasOwn(desktopLocations, process.platform);

/** For the desktop integration, an existing app without its engine is not an absent app. */
export function resolveChatgptCodex(): SetupCodex | undefined {
  const location = desktopLocations[process.platform];
  if (!location) return undefined;
  const [root, engine] = location;
  if (!lstatSync(root, { throwIfNoEntry: false })) return undefined;
  const path = join(root, engine);
  if (!executable(path)) throw new Error("ChatGPT’s bundled Codex executable is unavailable.");
  return { path, source: "ChatGPT desktop app" };
}

/** Resolve personal plugin commands, independently of managed launch requirements. */
export function resolveSetupCodex(selected?: string, resolvedPath = process.env.PATH): SetupCodex {
  if (process.platform === "win32") return { path: codexProgram(selected ?? "codex", { PATH: resolvedPath }), source: selected ? "Cotal’s selected executable" : "PATH" };
  let problem: unknown;
  const find = (paths: Iterable<string>): string | undefined => {
    for (const path of paths) {
      try { if (executable(path)) return path; }
      catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) problem ??= error;
      }
    }
    return undefined;
  };
  const path = find((resolvedPath ?? "").split(delimiter).filter(Boolean).map((dir) => resolve(dir, "codex")));
  if (path) return { path, source: "PATH" };
  const location = desktopLocations[process.platform];
  const bundled = location && find([join(...location)]);
  if (bundled) return { path: bundled, source: "ChatGPT desktop app" };
  if (problem) throw new Error(`Codex executable is not usable: ${(problem as Error).message}`, { cause: problem });
  throw new SetupCodexMissing();
}

export function setupCodexAvailable(resolvedPath?: string): boolean {
  try { return Boolean(resolveSetupCodex(undefined, resolvedPath)); }
  catch { return false; }
}
