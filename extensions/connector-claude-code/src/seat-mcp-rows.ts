/**
 * The saved rows of a Claude Code seat's MCP view (SPEC 13.22): one row per entry of the seat MCP
 * file, loaded or not, with a fixed status. A saved replace or remove targets these rows only; a live
 * row is never a saved target. Each row id binds the file's digest, so a row read before the file
 * changed no longer names an entry.
 */
import type { NativeMcpConnection, NativeMcpTransport, NativeRow } from "@cotal-ai/core";
import { createHmac } from "node:crypto";
import type { LiveServer } from "./mcp-change.js";
import { SEAT_MCP_UNSAFE, readSeatMcp, type SeatMcpSnapshot } from "./seat-mcp-file.js";
import { LEFT_OUT, entryDigest, type SeatMcpReport } from "./seat-mcp-launch.js";

/** A saved row: the entry's name and the digest of the file it was read from. */
export interface SavedServer { readonly name: string; readonly digest: string }

/** Scopes Claude Code reports for servers from its own settings, never a launch's `--mcp-config`. */
const SETTINGS_SCOPES = new Set(["user", "project", "local", "plugin", "managed", "enterprise", "claudeai"]);
const NEXT_START = "Saved: passed to Claude Code at the next start of this seat, if it still passes the checks";
const LOADED = "Saved: passed to Claude Code at this start";
const SHADOWED = "Saved: passed at this start, but Claude Code also has a server of this name from its own settings, which may be the one running";

function transport(entry: Record<string, unknown>): NativeMcpTransport {
  return entry.type === "stdio" || entry.type === "http" || entry.type === "sse" ? entry.type : "other";
}

function connection(status: string | undefined): NativeMcpConnection {
  switch (status) {
    case "connected": case "connecting": case "disconnected": case "failed": case "needs-auth": case "disabled": return status;
    case "pending": return "connecting";
    default: return "unknown";
  }
}

/** The status of one entry, from the launch's report and what Claude Code lists now. */
function status(name: string, entry: Record<string, unknown>, report: SeatMcpReport | undefined, live: readonly LiveServer[]): { text: string; connection: NativeMcpConnection } {
  const at = report?.entries[name];
  const digest = entryDigest(entry);
  if (!at || ("passed" in at ? at.passed : at.digest) !== digest) return { text: NEXT_START, connection: "unknown" };
  if ("left" in at) return { text: `Saved: not passed at this start, because ${LEFT_OUT[at.left]}`, connection: "unknown" };
  const rows = live.filter((s) => s.name === name);
  if (rows.some((s) => SETTINGS_SCOPES.has(s.scope))) return { text: SHADOWED, connection: "unknown" };
  return { text: LOADED, connection: connection(rows[0]?.status) };
}

/** The saved rows, and the id of each. An unsafe file gives one locked-looking note and no targets. */
export function savedMcpRows(file: { path: string; report?: SeatMcpReport }, live: readonly LiveServer[], salt: Buffer,
  ids: Map<string, SavedServer>): NativeRow[] {
  let snapshot: SeatMcpSnapshot;
  try { snapshot = readSeatMcp(file.path); } catch {
    const id = createHmac("sha256", salt).update("mcp\0saved-unsafe").digest("base64url");
    return [{ id, title: "saved MCP file", description: SEAT_MCP_UNSAFE.slice(0, 240), scope: "session", actions: [], origin: "configured", transport: "other", connection: "unknown" }];
  }
  return Object.entries(snapshot.servers).map(([name, entry]): NativeRow => {
    const id = createHmac("sha256", salt).update("mcp\0saved\0").update(snapshot.digest).update("\0").update(name).digest("base64url");
    ids.set(id, { name, digest: snapshot.digest });
    const s = status(name, entry, file.report, live);
    return { id, title: name, description: s.text, scope: "session", actions: [], origin: "configured", transport: transport(entry), connection: s.connection };
  });
}
