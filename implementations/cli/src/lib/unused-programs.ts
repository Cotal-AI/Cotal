import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const CLAUDE_CONNECTOR = "@cotal-ai/connector-claude-code";
const CLAUDE_PROGRAMS = ["linux-x64", "linux-arm64", "linux-x64-musl", "linux-arm64-musl", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64"];
/** The archive in the extensions prefix of the empty package that takes the place of each unused program. */
const EMPTY_PACKAGE = "unused-program.tgz";

/** `overrides` with the programs no built-in connector starts left out. A version already chosen for a connector stays.
 *
 *  The Agent SDK brings a whole Claude Code program, about 400 MB, as an optional package for each platform. The Claude
 *  connector only lists, reads and forks saved sessions with the SDK, which reads files and starts no program. npm
 *  installs the empty package at `archive` in place of each one, also over a program it installed before, and never asks
 *  the registry for them. The connector depends on the SDK under a name of its own, so another extension that needs the
 *  same SDK still gets the program. */
export function withoutUnusedPrograms(overrides: Readonly<Record<string, unknown>>, archive: string): Record<string, unknown> {
  const chosen = overrides[CLAUDE_CONNECTOR];
  return { ...overrides, [CLAUDE_CONNECTOR]: {
    ...(typeof chosen === "string" ? { ".": chosen } : chosen as object | undefined),
    ...Object.fromEntries(CLAUDE_PROGRAMS.map((target) => [`@anthropic-ai/claude-agent-sdk-${target}`, `file:${archive}`])),
  } };
}

/** An npm package archive: a tar with one short `package/package.json`. Stored and not compressed, so every Node writes
 *  the same bytes, which npm's lock file records. */
function emptyPackage(): Buffer {
  const manifest = Buffer.from(JSON.stringify({ name: "cotal-unused-program", version: "0.0.0", private: true }));
  const entry = Buffer.alloc(4 * 512); // the header, one block of content and the two empty blocks that end a tar
  const field = (offset: number, text: string): void => { entry.write(text, offset, "latin1"); };
  field(0, "package/package.json");
  for (const [offset, value, digits] of [[100, 0o644, 7], [108, 0, 7], [116, 0, 7], [124, manifest.length, 11], [136, 0, 11]] as const) field(offset, value.toString(8).padStart(digits, "0"));
  field(148, "        ");
  field(156, "0");
  field(257, "ustar\u000000");
  field(148, entry.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0");
  manifest.copy(entry, 512);
  return gzipSync(entry, { level: 0 });
}

/** Write those overrides and the empty package into an npm prefix before npm changes it. The caller owns the prefix.
 *  The overrides name the archive by its full path: npm looks for a relative one in the folder of the SDK when the SDK
 *  was installed before. An archive that a stopped run left incomplete is written again. */
export function leaveOutUnusedPrograms(prefix: string): void {
  const path = join(prefix, "package.json");
  if (!existsSync(path)) return;
  const manifest = JSON.parse(readFileSync(path, "utf8")) as { overrides?: Record<string, unknown> };
  const empty = resolve(prefix, EMPTY_PACKAGE), archive = emptyPackage();
  if (!existsSync(empty) || !readFileSync(empty).equals(archive)) writeFileSync(empty, archive);
  const overrides = withoutUnusedPrograms(manifest.overrides ?? {}, empty);
  if (JSON.stringify(overrides) !== JSON.stringify(manifest.overrides)) writeFileSync(path, JSON.stringify({ ...manifest, overrides }, null, 2) + "\n");
}
