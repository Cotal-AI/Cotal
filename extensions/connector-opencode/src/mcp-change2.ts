/**
 * MCP changes on a managed OpenCode v2 seat (SPEC 13.22, revision 17), at the seat's own location.
 *
 * Session: `PUT /api/experimental/mcp/:server` adds a server to the running location, or replaces one
 * of that name, and connects it. That route has no create-only form, so a name already listed is
 * replaced only after the owner confirmed its row. Enable, disable and remove use the connect,
 * disconnect and remove routes. A runtime entry wins over a file entry until restart, and a remove
 * leaves a tombstone until restart.
 *
 * Proof is bound to the location and the operation: each snapshot must name the seat's directory
 * with no workspace, and the change must leave one unique row of that name. `live: proved` means
 * OpenCode registered the change; the row's native state goes in `connection`, so a server that
 * failed or needs sign-in is never reported as connected.
 *
 * Changes run under the seat's one MCP write mutex, shared with the legacy `native-action` MCP
 * writes. A write is never aborted on a timer, and the mutex is released only when the native request
 * settles, so no second write enters while OpenCode may still act on the first. A write OpenCode
 * refuses before any effect (401, 403, 404) is refused, not unknown.
 *
 * `live: proved` means a row with that name is at the seat's location after the write. OpenCode does
 * not report which definition a row runs, and a plugin or policy can change it.
 *
 * The runtime route takes the config as given, with no `{env:}` or `{file:}` substitution, so values
 * are literal and a `ref` is not offered. SSE is not a transport OpenCode v2 lists. Saved changes are
 * not offered: whether OpenCode applies a written config file at once or at next start is not
 * proved for these releases.
 */
import type { McpChangeCell, McpDefinition, McpEvidence, McpSlot, McpTemplate } from "@cotal-ai/core";
import { McpRefused, NativeRefused, type McpApplyRequest, type McpDispatcher } from "@cotal-ai/connector-core";
import { object } from "./native-rows2.js";
import { mcpRowKey } from "./native-views2.js";
import { mcpRecords, openCodeLocation } from "./native-writes2.js";

const SESSION = { value: "session", effect: "now" } as const;
const NO_SSE = "OpenCode connects remote servers over streamable HTTP only";
const RESERVED = /^cotal(?:-|$)/;
const SHARED_HOST = "This agent shares its OpenCode server with other agents, so a server added here would reach them too";

/** One write at a time per seat, across `mcp-change` and the legacy native MCP actions. */
export interface WriteMutex { run<T>(write: () => Promise<T>): Promise<T> }
export function writeMutex(): WriteMutex {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(write: () => Promise<T>): Promise<T> {
      const next = tail.then(write, write);
      tail = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}

export interface OpenCodeMcpDeps {
  /** One call to the seat's OpenCode server. A write's refusal throws. */
  call(path: string, init?: RequestInit): Promise<unknown>;
  /** The launch-owned location directory, once known. */
  directory(): string | undefined;
  /** The row id the seat's MCP view gives a server. */
  rowId(key: string): string;
  /** A native change: the MCP view is stale. */
  changed(): void;
  /** The seat's MCP write mutex. */
  mutex: WriteMutex;
  /** The seat is one root of a shared OpenCode host. */
  sharedHost?: boolean;
}

/** OpenCode's runtime config for one definition. */
export function openCodeServerConfig(d: McpDefinition): Record<string, unknown> {
  const literal = (m: Record<string, McpSlot> | undefined) => m && Object.fromEntries(Object.entries(m).map(([k, s]) => {
    if (!("value" in s)) throw new McpRefused("field-unsupported");
    return [k, s.value];
  }));
  const s = d.server;
  if (s.transport === "stdio")
    return { type: "local", command: [s.command, ...(s.args ?? [])], ...(s.cwd ? { cwd: s.cwd } : {}), ...(s.env ? { environment: literal(s.env) } : {}) };
  if (s.transport === "sse") throw new McpRefused("field-unsupported");
  return { type: "remote", url: s.url, ...(s.headers ? { headers: literal(s.headers) } : {}) };
}

type Row = { name: string; status: unknown; id: string };

/** The rows of a snapshot, only when it is the seat's own location with no workspace. */
function located(snapshot: unknown, directory: string, rowId: (key: string) => string): Row[] {
  const location = object(object(snapshot).location);
  if (location.directory !== directory || location.workspaceID !== undefined) throw new Error("OpenCode did not confirm the seat's location");
  return mcpRecords(snapshot).map((r) => ({ name: r.name, status: r.status, id: rowId(mcpRowKey(r.name, r.integration)) }));
}

function connectionOf(status: unknown): McpEvidence["connection"] {
  switch (status) {
    case "connected": return "connected";
    case "pending": case "connecting": return "connecting";
    case "needs_auth": case "needs-auth": return "needs-auth";
    case "failed": return "failed";
    case "disabled": return "disabled";
    default: return undefined;
  }
}

/** What the snapshot after the write proves for `name`. */
export function openCodeProof(after: readonly Row[], name: string, want: "present" | "absent" | "disabled"): McpEvidence {
  const rows = after.filter((r) => r.name === name);
  if (want === "absent") return { durable: "not-applicable", live: rows.length === 0 ? "proved" : "unknown" };
  if (rows.length !== 1) return { durable: "not-applicable", live: "unknown" };
  const connection = connectionOf(rows[0]!.status);
  if (connection === undefined) return { durable: "not-applicable", live: "unknown" };
  const live = want === "disabled" ? (connection === "disabled" ? "proved" : "unknown") : (connection === "disabled" ? "unknown" : "proved");
  return { durable: "not-applicable", live, connection };
}

export function openCodeMcp(deps: OpenCodeMcpDeps): McpDispatcher {
  const shared = (op: McpChangeCell["op"]): McpChangeCell => ({ op, persistence: [], availability: { locked: SHARED_HOST } });
  const cell = (transport: McpTemplate["transport"]): McpTemplate => deps.sharedHost
    ? { transport, persistence: [], fields: { cwd: false, env: false, headers: false, ref: [] }, availability: { locked: SHARED_HOST } }
    : transport === "sse"
    ? { transport, persistence: [], fields: { cwd: false, env: false, headers: false, ref: [] }, availability: { locked: NO_SSE } }
    : { transport, persistence: [SESSION], fields: { cwd: transport === "stdio", env: transport === "stdio", headers: transport === "http", ref: [] }, availability: "enabled" };
  const change = (op: McpChangeCell["op"]): McpChangeCell => deps.sharedHost ? shared(op) : ({ op, persistence: [SESSION], availability: "enabled" });
  const route = (directory: string, name: string, suffix = "") =>
    openCodeLocation(`/api/experimental/mcp/${encodeURIComponent(name)}${suffix}`, directory);
  const snapshot = async (directory: string) => located(await deps.call(openCodeLocation("/api/mcp", directory)), directory, deps.rowId);
  const plan = (r: McpApplyRequest, before: readonly Row[], directory: string) => {
    if (r.op === "create") {
      const d = r.definition!.reveal();
      const config = openCodeServerConfig(d);
      if (RESERVED.test(d.name)) throw new McpRefused("locked");
      const existing = before.filter((x) => x.name === d.name);
      if (existing.length > 1) throw new McpRefused("stale-replace");
      if (existing.length === 1 && r.replace === undefined) throw new McpRefused("exists");
      if (r.replace !== undefined && existing[0]?.id !== r.replace) throw new McpRefused("stale-replace");
      return { name: d.name, want: "present" as const, path: route(directory, d.name), init: { method: "PUT", body: JSON.stringify({ config }), headers: { "content-type": "application/json" } } };
    }
    const rows = before.filter((x) => x.id === r.resourceId);
    if (rows.length !== 1) throw new McpRefused("not-found");
    const name = rows[0]!.name;
    if (RESERVED.test(name)) throw new McpRefused("locked");
    if (before.filter((x) => x.name === name).length !== 1) throw new McpRefused("not-found");
    const suffix = r.op === "remove" ? "" : r.op === "enable" ? "/connect" : "/disconnect";
    const want = r.op === "remove" ? "absent" as const : r.op === "disable" ? "disabled" as const : "present" as const;
    return { name, want, path: route(directory, name, suffix), init: { method: r.op === "remove" ? "DELETE" : "POST" } };
  };
  return {
    cells: () => ({ templates: [cell("stdio"), cell("http"), cell("sse")], changes: [change("enable"), change("disable"), change("remove")] }),
    apply: (r: McpApplyRequest): Promise<McpEvidence> => deps.mutex.run(async () => {
      // The lane gave this change up while it waited for the writer: no native call at all.
      if (r.expired()) throw new McpRefused("busy");
      if (deps.sharedHost) throw new McpRefused("locked");
      const directory = deps.directory();
      if (!directory) throw new McpRefused("locked");
      const step = plan(r, await snapshot(directory), directory);
      if (deps.directory() !== directory) throw new McpRefused("locked");
      r.fence();
      try {
        await deps.call(step.path, step.init);
      } catch (e) {
        if (e instanceof NativeRefused && (e.code === "permission-denied" || e.code === "not-found")) throw new McpRefused(e.code === "not-found" ? "not-found" : "locked");
        throw e;
      } finally {
        deps.changed();
      }
      return openCodeProof(await snapshot(directory), step.name, step.want);
    }),
  };
}
