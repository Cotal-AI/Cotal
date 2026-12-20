/**
 * MCP changes on a structured Claude Code seat (SPEC 13.22, revision 17): session changes only.
 *
 * Claude Code's control request `mcp_set_servers` replaces the set of servers that request added
 * earlier. The seat keeps that set, `owned`, and sends it with the one change. `owned` changes only
 * after Claude Code answers, and the answer's `added`, `removed` and `errors` decide the result for
 * the named server. A reply that does not say is unknown, never applied.
 *
 * Only entries in the seat's own set are changed. A create whose name is live in any loaded scope
 * needs `replace`, and `replace` must name a row of that set. Enable and disable are not offered:
 * Claude Code keeps those per project. A stdio server has no working directory field, and a value
 * holding `${` is refused because Claude Code would expand it. A reference is not offered: Claude
 * Code's dynamic servers read the CLI's environment, which the seat filters.
 *
 * An interactive seat offers no MCP change, and a saved change is not offered: the saved form needs
 * a seat-owned config file, which this release does not have. A seat launched with exclusive MCP
 * runs only the servers its launch names, so it takes no server added from Cloud.
 */
import type { McpChangeCell, McpDefinition, McpEvidence, McpSlot, McpTemplate } from "@cotal-ai/core";
import { McpRefused, type McpApplyRequest, type McpDispatcher } from "@cotal-ai/connector-core";

const SESSION = { value: "session", effect: "now" } as const;
const NO_TOGGLE = "Claude Code keeps enable and disable per project, so they are not offered here";
const EXCLUSIVE = "This seat runs only the MCP servers its launch names (exclusive MCP), so saved servers are not offered";
const RESERVED = /^cotal(?:-|$)/;

/** One row of the seat's live MCP inventory: its native name and scope. */
export interface LiveServer { readonly name: string; readonly scope: string; readonly status: string }

/** Claude Code's dynamic-server config for one definition. Refuses what Claude Code would rewrite. */
export function claudeServerConfig(d: McpDefinition): Record<string, unknown> {
  const literal = (s: McpSlot): string => {
    if (!("value" in s)) throw new McpRefused("field-unsupported");
    if (s.value.includes("${")) throw new McpRefused("field-unsupported");
    return s.value;
  };
  const map = (m: Record<string, McpSlot> | undefined) => m && Object.fromEntries(Object.entries(m).map(([k, v]) => [k, literal(v)]));
  const s = d.server;
  if (s.transport === "stdio") {
    if (s.cwd !== undefined) throw new McpRefused("field-unsupported");
    for (const v of [s.command, ...(s.args ?? [])]) if (v.includes("${")) throw new McpRefused("field-unsupported");
    return { type: "stdio", command: s.command, args: s.args ?? [], ...(s.env ? { env: map(s.env) } : {}) };
  }
  if (s.url.includes("${")) throw new McpRefused("field-unsupported");
  return { type: s.transport, url: s.url, ...(s.headers ? { headers: map(s.headers) } : {}) };
}

/** What `mcp_set_servers` said about `name`: added, removed, refused, or nothing. */
export function setServersVerdict(reply: Record<string, unknown>, name: string): "added" | "removed" | "error" | "silent" {
  const list = (v: unknown): string[] | undefined => Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;
  const errors = reply.errors;
  if (errors !== undefined && (typeof errors !== "object" || errors === null || Array.isArray(errors))) return "silent";
  if (errors && Object.hasOwn(errors, name)) return "error";
  const added = list(reply.added), removed = list(reply.removed);
  if (added === undefined || removed === undefined) return "silent";
  if (added.includes(name)) return "added";
  if (removed.includes(name)) return "removed";
  return "silent";
}

export interface ClaudeMcpOptions {
  /** The structured seat's control request. */
  readonly ask: (request: { subtype: string } & Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** The row of the seat's latest MCP view with this id, or undefined. */
  readonly row: (resourceId: string) => LiveServer | undefined;
  /** The seat's live MCP inventory now, or undefined when Claude Code did not report one. */
  readonly live: () => Promise<readonly LiveServer[] | undefined>;
  /** The seat runs only the servers its launch names: it takes no server added from Cloud. */
  readonly exclusive?: boolean;
}

/** The MCP dispatcher of a structured Claude Code seat. */
export function claudeMcp(o: ClaudeMcpOptions): McpDispatcher & { owned(): ReadonlySet<string> } {
  const owned = new Map<string, Record<string, unknown>>();
  const template = (transport: McpTemplate["transport"]): McpTemplate => o.exclusive
    ? { transport, persistence: [], fields: { cwd: false, env: false, headers: false, ref: false }, availability: { locked: EXCLUSIVE } }
    : { transport, persistence: [SESSION], fields: { cwd: false, env: transport === "stdio", headers: transport !== "stdio", ref: false }, availability: "enabled" };
  const toggle = (op: "enable" | "disable"): McpChangeCell => ({ op, persistence: [], availability: { locked: NO_TOGGLE } });
  const send = async (r: McpApplyRequest, next: Map<string, Record<string, unknown>>, name: string) => {
    r.fence();
    return setServersVerdict(await o.ask({ subtype: "mcp_set_servers", servers: Object.fromEntries(next) }), name);
  };
  const liveState = async (name: string): Promise<McpEvidence["live"]> => {
    const live = await o.live();
    if (live === undefined) return "unknown";
    return live.some((s) => s.name === name) ? "proved" : "absent";
  };
  const create = async (r: McpApplyRequest): Promise<McpEvidence> => {
    const d = r.definition!.reveal();
    const entry = claudeServerConfig(d);
    if (RESERVED.test(d.name)) throw new McpRefused("locked");
    const live = await o.live();
    if (live === undefined) throw new Error("Claude Code did not report its MCP servers");
    if (r.replace === undefined) {
      if (owned.has(d.name) || live.some((s) => s.name === d.name)) throw new McpRefused("exists");
    } else {
      const target = o.row(r.replace);
      if (!target || target.name !== d.name || !owned.has(d.name)) throw new McpRefused("stale-replace");
    }
    const next = new Map(owned).set(d.name, entry);
    // A per-server error or a reply that does not name the server leaves the outcome unknown, and the
    // entry is not kept, so the next change does not submit it again.
    if (await send(r, next, d.name) !== "added") throw new Error("Claude Code did not say the server was added");
    owned.set(d.name, entry);
    return { durable: "not-applicable", live: await liveState(d.name) === "proved" ? "proved" : "unknown" };
  };
  const remove = async (r: McpApplyRequest): Promise<McpEvidence> => {
    const target = o.row(r.resourceId!);
    if (!target) throw new McpRefused("not-found");
    if (RESERVED.test(target.name)) throw new McpRefused("locked");
    if (!owned.has(target.name)) throw new McpRefused("locked");
    const next = new Map(owned);
    next.delete(target.name);
    // A refused or silent remove keeps the entry, so the seat can still name it later.
    if (await send(r, next, target.name) !== "removed") throw new Error("Claude Code did not say the server was removed");
    owned.delete(target.name);
    const state = await liveState(target.name);
    return { durable: "not-applicable", live: state === "absent" ? "proved" : "unknown" };
  };
  return {
    owned: () => new Set(owned.keys()),
    cells: () => ({
      templates: [template("stdio"), template("http"), template("sse")],
      changes: [toggle("enable"), toggle("disable"), { op: "remove", persistence: [SESSION], availability: "enabled" }],
    }),
    async apply(r: McpApplyRequest): Promise<McpEvidence> {
      if (r.persistence !== "session" || r.op === "enable" || r.op === "disable") throw new McpRefused("locked");
      if (o.exclusive && r.op === "create") throw new McpRefused("locked");
      return r.op === "create" ? create(r) : remove(r);
    },
  };
}
