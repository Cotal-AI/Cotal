import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CLAUDE_CONNECTOR = "@cotal-ai/connector-claude-code";
const CLAUDE_PROGRAMS = ["linux-x64", "linux-arm64", "linux-x64-musl", "linux-arm64-musl", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64"];

/** npm `overrides` for the Claude connector. The Agent SDK brings a whole Claude Code program, about 400 MB, as an
 *  optional package for each platform. The connector only lists, reads and forks saved sessions with the SDK, which
 *  reads files and starts no program. npm goes on without an optional package whose version it cannot find, so each
 *  one is pointed at a version that does not exist. The connector depends on the SDK under a name of its own, so
 *  another extension that needs the same SDK still gets the program. */
const claudeOverrides: Readonly<Record<string, string>> = Object.fromEntries(
  CLAUDE_PROGRAMS.map((target) => [`@anthropic-ai/claude-agent-sdk-${target}`, "0.0.0-unused"]));

/** `overrides` with the programs no built-in connector starts left out. A version already chosen for a connector stays. */
export function withoutUnusedPrograms(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const chosen = overrides[CLAUDE_CONNECTOR];
  return { ...overrides, [CLAUDE_CONNECTOR]: { ...(typeof chosen === "string" ? { ".": chosen } : chosen as object | undefined), ...claudeOverrides } };
}

/** Write those overrides into an extensions prefix before npm changes it. The caller holds the prefix writer lock. */
export function leaveOutUnusedPrograms(prefix: string): void {
  const path = join(prefix, "package.json");
  if (!existsSync(path)) return;
  const manifest = JSON.parse(readFileSync(path, "utf8")) as { overrides?: Record<string, unknown> };
  const overrides = withoutUnusedPrograms(manifest.overrides);
  if (JSON.stringify(overrides) !== JSON.stringify(manifest.overrides)) writeFileSync(path, JSON.stringify({ ...manifest, overrides }, null, 2) + "\n");
}
