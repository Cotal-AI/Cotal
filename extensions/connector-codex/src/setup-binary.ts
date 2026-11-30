import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";

const desktopCandidates: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"],
  linux: ["/usr/lib/chatgpt/resources/codex"],
};

export class SetupCodexMissing extends Error {
  constructor() {
    const desktop = desktopCandidates[process.platform] ? " or install the ChatGPT desktop app" : "";
    super(`Codex is unavailable. Install the Codex CLI and put \`codex\` on PATH${desktop}, then run \`cotal setup\` again.`);
  }
}

interface SetupCodex {
  readonly path: string;
  readonly source: "PATH" | "ChatGPT desktop app";
}

function executable(path: string): boolean {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
  accessSync(path, constants.X_OK);
  return true;
}

/** Resolve personal plugin commands, independently of managed launch requirements. */
export function resolveSetupCodex(): SetupCodex {
  if (process.platform === "win32") return { path: "codex", source: "PATH" };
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
  const path = find((process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => resolve(dir, "codex")));
  if (path) return { path, source: "PATH" };
  const bundled = find(desktopCandidates[process.platform] ?? []);
  if (bundled) return { path: bundled, source: "ChatGPT desktop app" };
  if (problem) throw new Error(`Codex executable is not usable: ${(problem as Error).message}`, { cause: problem });
  throw new SetupCodexMissing();
}

export function setupCodexAvailable(): boolean {
  try { return Boolean(resolveSetupCodex()); }
  catch { return false; }
}
