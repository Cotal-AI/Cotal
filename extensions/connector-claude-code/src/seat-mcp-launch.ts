/**
 * What a Claude Code launch does with the seat MCP file (SPEC 13.22): it reads the file under its lock,
 * checks each entry against the rules of a create now, and passes Claude Code a private launch copy
 * of what passed, before the operator's configs. `--mcp-config` names the copy, never the seat file.
 * An entry is left out, and its saved row says why, when the computer's user has not allowed MCP
 * servers from Cloud, when it breaks a rule, when it names a variable the launch does not pass, or
 * when the launch itself passes a server of that name. One stored entry never refuses the launch.
 *
 * The seat learns its file from `COTAL_CLAUDE_SEAT_MCP` only when that equals the path its workspace
 * root and lifecycle name, and the launch's report from a private launch file.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { canonicalJson, writeLaunchArtifact } from "@cotal-ai/core";
import { storedEntryVerdict } from "./claude-mcp-config.js";
import { SEAT_MCP_WINDOWS, readSeatMcpLocked, seatMcpPath, seatMcpSupported } from "./seat-mcp-file.js";

/** The env name that carries the seat file's path into the seat. */
export const SEAT_MCP_FILE_ENV = "COTAL_CLAUDE_SEAT_MCP";
/** Set to `1` when the seat was launched with exclusive MCP and therefore has no seat file. */
export const SEAT_MCP_EXCLUSIVE_ENV = "COTAL_CLAUDE_SEAT_MCP_EXCLUSIVE";
/** The env name that carries the names a saved reference may use, as a JSON array. */
export const SEAT_MCP_REFS_ENV = "COTAL_CLAUDE_SEAT_MCP_REFS";
/** The env name that carries the path of the launch's report. */
export const SEAT_MCP_REPORT_ENV = "COTAL_CLAUDE_SEAT_MCP_REPORT";
const REPORT_MAX_BYTES = 1024 * 1024;
const REF_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const EXCLUSIVE = "This seat runs only the MCP servers its launch names (exclusive MCP), so saved servers are not offered";
const NOT_LAUNCHED = "This Claude Code was not launched by Cotal, so it has no seat file for saved servers";

/** Why a stored entry was left out of the launch copy. */
export type LeftOut = "consent" | "ref" | "rules" | "operator";
export const LEFT_OUT: Record<LeftOut, string> = {
  consent: "this computer does not allow MCP servers from Cloud for this agent (run `cotal host mcp` on it to see why)",
  ref: "it names a variable this launch does not pass",
  rules: "it no longer meets the rules for a server from Cloud",
  operator: "the agent's launch runs a server of that name instead",
};

/** What the launch found: the file's digest, the names the launch itself passes, and for each entry
 *  the digest it was passed with or why it was left out. `unsafe` when the file could not be used. */
export interface SeatMcpReport {
  readonly digest?: string;
  readonly unsafe?: true;
  readonly operator: string[];
  readonly entries: Record<string, { passed: string } | { left: LeftOut; digest: string }>;
}

export interface SeatMcpLaunchInput {
  readonly workspaceRoot?: string;
  readonly lifecycleUid?: string;
  readonly envAllow?: readonly string[];
  /** The environment Claude Code starts with: a reference may name only what it holds. */
  readonly childEnv: Readonly<Record<string, string>>;
  readonly exclusive: boolean;
  /** Whether the computer's user allows MCP servers from Cloud, as the Manager read it for this launch. */
  readonly consent: boolean;
  /** The server names the launch passes itself: the operator's, Cotal's own and the tools config. */
  readonly operator: readonly string[];
}

/** The digest an entry is passed with, to tell a later change to it. A value that has no canonical
 *  form gets a fixed digest, never a throw. */
export function entryDigest(entry: unknown): string {
  try { return createHash("sha256").update(canonicalJson(entry)).digest("hex"); } catch { return "unreadable"; }
}

/** The names a saved reference may use: the approved `spawn.env` names Claude Code receives under that
 *  spelling, never a `COTAL_` name. */
function allowedRefs(envAllow: readonly string[], childEnv: Readonly<Record<string, string>>): string[] {
  return [...new Set(envAllow.filter((n) => REF_NAME.test(n) && !n.toUpperCase().startsWith("COTAL_") && Object.hasOwn(childEnv, n)))];
}

/** The copy's servers and the report, from what the file holds now. */
function check(path: string, input: SeatMcpLaunchInput, refs: ReadonlySet<string>): { servers: Record<string, unknown>; report: SeatMcpReport } {
  const operator = [...new Set(input.operator)];
  // Null-prototype maps: an entry named `__proto__` is an own key, never a prototype.
  const servers = Object.create(null) as Record<string, unknown>;
  let snapshot;
  try { snapshot = readSeatMcpLocked(path); } catch { return { servers, report: { unsafe: true, operator, entries: Object.create(null) } }; }
  const entries = Object.create(null) as SeatMcpReport["entries"];
  for (const [name, entry] of Object.entries(snapshot.servers)) {
    const verdict = storedEntryVerdict(name, entry, refs);
    const left: LeftOut | undefined = verdict === "rules" ? "rules" : operator.includes(name) ? "operator" : !input.consent ? "consent" : verdict === "passed" ? undefined : verdict;
    if (left) { entries[name] = { left, digest: entryDigest(entry) }; continue; }
    servers[name] = entry;
    entries[name] = { passed: entryDigest(entry) };
  }
  return { servers, report: { digest: snapshot.digest, operator, entries } };
}

/**
 * The seat file's part of a launch: the `--mcp-config` arguments for the copy, to go before the
 * operator's configs, and the env that tells the seat about its file. Undefined when the launch has
 * no seat file at all.
 */
export function seatMcpLaunch(input: SeatMcpLaunchInput, artifacts: string[]): { args: string[]; env: Record<string, string> } | undefined {
  if (input.exclusive) return { args: [], env: { [SEAT_MCP_EXCLUSIVE_ENV]: "1" } };
  if (!seatMcpSupported()) return undefined;
  const path = seatMcpPath(input.workspaceRoot, input.lifecycleUid);
  if (!path) return undefined;
  const refs = allowedRefs(input.envAllow ?? [], input.childEnv);
  const { servers, report } = check(path, input, new Set(refs));
  const args = Object.keys(servers).length
    ? ["--mcp-config", writeLaunchArtifact(artifacts, "cotal-claude-saved-mcp-", "mcp.json", JSON.stringify({ mcpServers: servers }))]
    : [];
  const reportPath = writeLaunchArtifact(artifacts, "cotal-claude-saved-mcp-", "report.json", JSON.stringify(report));
  return { args, env: { [SEAT_MCP_FILE_ENV]: path, [SEAT_MCP_REFS_ENV]: JSON.stringify(refs), [SEAT_MCP_REPORT_ENV]: reportPath } };
}

/** Why a seat with this env has no seat file, as fixed text for a locked cell, or undefined. */
export function seatMcpAbsence(env: NodeJS.ProcessEnv): string | undefined {
  if (env[SEAT_MCP_EXCLUSIVE_ENV] === "1") return EXCLUSIVE;
  if (!seatMcpSupported()) return SEAT_MCP_WINDOWS;
  return seatMcpFromEnv(env) ? undefined : NOT_LAUNCHED;
}

function readReport(path: string | undefined): SeatMcpReport | undefined {
  if (!path) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > REPORT_MAX_BYTES || info.uid !== process.getuid?.()) return undefined;
    const buf = Buffer.alloc(info.size);
    let read = 0;
    while (read < info.size) { const n = readSync(fd, buf, read, info.size - read, read); if (n === 0) break; read += n; }
    const r = JSON.parse(buf.subarray(0, read).toString("utf8")) as SeatMcpReport;
    if (typeof r !== "object" || r === null || !Array.isArray(r.operator) || typeof r.entries !== "object" || r.entries === null) return undefined;
    return { ...r, entries: Object.assign(Object.create(null), r.entries) as SeatMcpReport["entries"] };
  } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
}

/** The seat file, its allowed references and the launch's report, as the seat reads them from its
 *  env. The path counts only when it is the one the seat's workspace root and lifecycle name, and no
 *  exclusive marker is set. */
export function seatMcpFromEnv(env: NodeJS.ProcessEnv): { path: string; refs: ReadonlySet<string>; report?: SeatMcpReport } | undefined {
  const path = env[SEAT_MCP_FILE_ENV]?.trim();
  if (!path || env[SEAT_MCP_EXCLUSIVE_ENV] === "1" || !seatMcpSupported()) return undefined;
  let expected: string | undefined;
  try { expected = seatMcpPath(env.COTAL_WORKSPACE_ROOT, env.COTAL_LIFECYCLE_UID); } catch { return undefined; }
  if (path !== expected) return undefined;
  let refs: unknown;
  try { refs = JSON.parse(env[SEAT_MCP_REFS_ENV] ?? "[]"); } catch { refs = []; }
  const names = Array.isArray(refs) ? refs.filter((n): n is string => typeof n === "string" && REF_NAME.test(n) && !n.toUpperCase().startsWith("COTAL_")) : [];
  const report = readReport(env[SEAT_MCP_REPORT_ENV]);
  return { path, refs: new Set(names), ...(report ? { report } : {}) };
}
