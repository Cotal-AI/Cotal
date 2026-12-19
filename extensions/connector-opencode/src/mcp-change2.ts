/**
 * MCP changes on a managed OpenCode v2 seat (SPEC 13.22, revision 17), at the seat's own location.
 *
 * Session: `PUT /api/experimental/mcp/:server` adds a server to the running location, or replaces one
 * of that name, and connects it at once. That route has no create-only form, so a name already listed
 * is replaced only after the owner confirmed its row. Enable, disable and remove use the connect,
 * disconnect and remove routes. A runtime entry wins over a file entry until restart, and a remove
 * leaves a tombstone until restart; the result reports what the location lists afterwards.
 *
 * The runtime route takes the config as given, with no `{env:}` or `{file:}` substitution, so values
 * are literal and a `ref` is not offered. SSE is not a transport OpenCode v2 lists. Saved changes are
 * not offered: whether OpenCode applies a written config file at once or at next start is not
 * proved for these releases.
 */
import type { McpChangeCell, McpDefinition, McpEvidence, McpSlot, McpTemplate } from "@cotal-ai/core";
import { McpRefused, type McpApplyRequest, type McpDispatcher } from "@cotal-ai/connector-core";
import { mcpRowKey } from "./native-views2.js";
import { mcpRecords, openCodeLocation } from "./native-writes2.js";

const SESSION = { value: "session", effect: "now" } as const;
const NO_SSE = "OpenCode connects remote servers over streamable HTTP only";

export interface OpenCodeMcpDeps {
  /** One call to the seat's OpenCode server. A write's refusal throws. */
  call(path: string, init?: RequestInit): Promise<unknown>;
  /** The launch-owned location directory, once known. */
  directory(): string | undefined;
  /** The row id the seat's MCP view gives a server. */
  rowId(key: string): string;
  /** A native change: the MCP view is stale. */
  changed(): void;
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

export function openCodeMcp(deps: OpenCodeMcpDeps): McpDispatcher {
  const cell = (transport: McpTemplate["transport"]): McpTemplate => transport === "sse"
    ? { transport, persistence: [], fields: { cwd: false, env: false, headers: false, ref: false }, availability: { locked: NO_SSE } }
    : { transport, persistence: [SESSION], fields: { cwd: transport === "stdio", env: transport === "stdio", headers: transport === "http", ref: false }, availability: "enabled" };
  const change = (op: McpChangeCell["op"]): McpChangeCell => ({ op, persistence: [SESSION], availability: "enabled" });
  const listed = async (directory: string) => {
    const records = mcpRecords(await deps.call(openCodeLocation("/api/mcp", directory)));
    return records.map((r) => ({ ...r, id: deps.rowId(mcpRowKey(r.name, r.integration)) }));
  };
  const route = (directory: string, name: string, suffix = "") =>
    openCodeLocation(`/api/experimental/mcp/${encodeURIComponent(name)}${suffix}`, directory);
  const live = (status: unknown, want: "present" | "absent" | "disabled"): McpEvidence["live"] => {
    if (want === "absent") return status === undefined ? "proved" : "unknown";
    if (want === "disabled") return status === "disabled" ? "proved" : "unknown";
    return status === undefined || status === "disabled" ? "unknown" : "proved";
  };
  return {
    cells: () => ({ templates: [cell("stdio"), cell("http"), cell("sse")], changes: [change("enable"), change("disable"), change("remove")] }),
    async apply(r: McpApplyRequest): Promise<McpEvidence> {
      const directory = deps.directory();
      if (!directory) throw new McpRefused("locked");
      const before = await listed(directory);
      let name: string;
      let path: string;
      let init: RequestInit;
      let want: "present" | "absent" | "disabled";
      if (r.op === "create") {
        const d = r.definition!.reveal();
        const config = openCodeServerConfig(d);
        const existing = before.find((x) => x.name === d.name);
        if (existing && r.replace === undefined) throw new McpRefused("exists");
        if (r.replace !== undefined && existing?.id !== r.replace) throw new McpRefused("stale-replace");
        name = d.name;
        path = route(directory, name);
        init = { method: "PUT", body: JSON.stringify({ config }), headers: { "content-type": "application/json" } };
        want = "present";
      } else {
        const row = before.find((x) => x.id === r.resourceId);
        if (!row) throw new McpRefused("not-found");
        name = row.name;
        path = route(directory, name, r.op === "remove" ? "" : r.op === "enable" ? "/connect" : "/disconnect");
        init = { method: r.op === "remove" ? "DELETE" : "POST" };
        want = r.op === "remove" ? "absent" : r.op === "disable" ? "disabled" : "present";
      }
      if (deps.directory() !== directory) throw new McpRefused("locked");
      try {
        await deps.call(path, init);
      } finally {
        deps.changed();
      }
      const after = (await listed(directory)).find((x) => x.name === name);
      return { durable: "not-applicable", live: live(after?.status, want) };
    },
  };
}
