import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { EpEnvelopeError, type LaunchSpec } from "@cotal-ai/core";

export const CLAUDE_BYPASS_BLOCKER_ID = "claude-bypass-permissions";
const KEY = "skipDangerousModePermissionPrompt";

const refuse = (message: string): never => {
  throw new EpEnvelopeError("failed-precondition", message, undefined, "not-executed");
};

/** Validate first, then locate top-level member values in the original bytes without reformatting. */
function acceptInJson(source: string): string {
  let object: unknown;
  try { object = JSON.parse(source); } catch { return refuse("Claude Code user settings must contain valid JSON."); }
  if (object === null || typeof object !== "object" || Array.isArray(object))
    return refuse("Claude Code user settings must contain a JSON object.");
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[^\s\x22\x7b\x7d\x5b\x5d:,]+|[{}\[\]:,]/g;
  let depth = 0, key: RegExpExecArray | undefined, colon = false, value: number | undefined;
  let range: [number, number] | undefined;
  for (const token of source.matchAll(tokens)) {
    const text = token[0];
    const at = token.index;
    if (depth === 1 && colon) {
      if (value === undefined) value = at;
      else if (text === "," || text === "}") {
        if (key && JSON.parse(key[0]) === KEY) {
          if (range) return refuse("Claude Code user settings contain more than one bypass confirmation key.");
          range = [value, source.slice(value, at).trimEnd().length + value];
        }
        key = undefined;
        colon = false;
        value = undefined;
      }
    } else if (depth === 1) {
      if (text.startsWith('"')) key = token;
      if (text === ":") colon = true;
    }
    if (text === "{" || text === "[") depth++;
    if (text === "}" || text === "]") depth--;
  }
  if (range) return `${source.slice(0, range[0])}true${source.slice(range[1])}`;
  const at = source.indexOf("{") + 1;
  return `${source.slice(0, at)}"${KEY}": true${Object.keys(object).length ? "," : ""}${source.slice(at)}`;
}

function current(path: string): Stats | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink()))
    return refuse("Claude Code user settings must be a regular file, not a symbolic link.");
  return stat;
}

function unchanged(a: Stats | undefined, b: Stats | undefined): boolean {
  return a === undefined || b === undefined ? a === b : a.dev === b.dev && a.ino === b.ino && a.mode === b.mode
    && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function recordAcceptance(dir: string): void {
  const path = join(dir, "settings.json"), temp = join(dir, `.cotal-startup-${randomUUID()}`);
  let ownsTemp = false;
  try {
    const before = current(path);
    let source = "{}\n";
    if (before) {
      const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        if (!unchanged(before, fstatSync(fd))) return refuse("Claude Code user settings changed during confirmation. Try again.");
        source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
      } finally { closeSync(fd); }
    }
    const updated = acceptInJson(source);
    if (updated === source) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(temp, "wx", 0o600);
    ownsTemp = true;
    try {
      writeFileSync(fd, updated);
      fchmodSync(fd, before ? before.mode & 0o7777 : 0o600);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (!unchanged(before, current(path))) return refuse("Claude Code user settings changed during confirmation. Try again.");
    renameSync(temp, path);
    ownsTemp = false;
  } catch (error) {
    if (error instanceof EpEnvelopeError) throw error;
    throw new EpEnvelopeError("unavailable", "Could not update Claude Code user settings.", undefined, "not-executed");
  } finally {
    if (ownsTemp) try { unlinkSync(temp); } catch { /* The settings file was not changed. */ }
  }
}

export function claudeStartupAcceptance(env: Record<string, string>): LaunchSpec["confirmStartupBlocker"] {
  const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  const dir = env.CLAUDE_CONFIG_DIR?.trim() || (home ? join(home, ".claude") : undefined);
  if (!dir || !isAbsolute(dir)) return undefined;
  return { id: CLAUDE_BYPASS_BLOCKER_ID, accept: () => recordAcceptance(dir) };
}
