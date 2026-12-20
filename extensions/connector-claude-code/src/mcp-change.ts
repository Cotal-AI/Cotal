/**
 * MCP changes on a structured Claude Code seat (SPEC 13.22, revision 17): session changes only.
 *
 * Claude Code's control request `mcp_set_servers` replaces the set of servers that request added
 * earlier. The seat keeps that set, `owned`, in memory only, because the next request must name it;
 * nothing of it is written or logged. `owned` changes only after Claude Code answers, and the answer's
 * `added`, `removed` and `errors` decide the result for the named server. A server in both `added` and
 * `errors` is registered with its connection failed. After an outcome Cotal cannot read, the seat
 * refuses further session changes until it restarts, so no set built from a stale `owned` is sent.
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
const STALE = "An earlier change to this session's servers was not confirmed; restart the agent to change them again";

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
export function setServersVerdict(reply: Record<string, unknown>, name: string): "added" | "added-failed" | "removed" | "error" | "silent" {
  const list = (v: unknown): string[] | undefined => Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;
  const errors = reply.errors;
  if (errors !== undefined && (typeof errors !== "object" || errors === null || Array.isArray(errors))) return "silent";
  const failed = errors !== undefined && Object.hasOwn(errors, name);
  const added = list(reply.added), removed = list(reply.removed);
  if (added === undefined || removed === undefined) return failed ? "error" : "silent";
  // The SDK lists a server that registered but failed to connect in both `added` and `errors`.
  if (added.includes(name)) return failed ? "added-failed" : "added";
  if (failed) return "error";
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
  let stale = false;
  const locked = (reason: string): McpTemplate["availability"] => ({ locked: reason });
  const template = (transport: McpTemplate["transport"]): McpTemplate => o.exclusive || stale
    ? { transport, persistence: [], fields: { cwd: false, env: false, headers: false, ref: [] }, availability: locked(o.exclusive ? EXCLUSIVE : STALE) }
    : { transport, persistence: [SESSION], fields: { cwd: false, env: transport === "stdio", headers: transport !== "stdio", ref: [] }, availability: "enabled" };
  const toggle = (op: "enable" | "disable"): McpChangeCell => ({ op, persistence: [], availability: { locked: NO_TOGGLE } });
  /** Send the next set. The fence runs immediately before the control write: it reads the consent
   *  again for any set, since every set restarts the servers it names. Any outcome Cotal cannot read
   *  marks the seat stale. */
  const send = async (r: McpApplyRequest, next: Map<string, Record<string, unknown>>, name: string) => {
    if (stale) throw new McpRefused("locked");
    r.fence({ runs: next.size > 0 });
    try {
      const verdict = setServersVerdict(await o.ask({ subtype: "mcp_set_servers", servers: Object.fromEntries(next) }), name);
      if (verdict === "silent") stale = true;
      return verdict;
    } catch (e) {
      stale = true;
      throw e;
    }
  };
  const inventory = async (): Promise<readonly LiveServer[]> => {
    const live = await o.live();
    if (live === undefined) throw new Error("Claude Code did not report its MCP servers");
    return live;
  };
  const liveState = async (name: string): Promise<McpEvidence["live"]> => {
    let live: readonly LiveServer[] | undefined;
    try { live = await o.live(); } catch { return "unknown"; }
    if (live === undefined) return "unknown";
    return live.some((s) => s.name === name) ? "proved" : "absent";
  };
  const create = async (r: McpApplyRequest): Promise<McpEvidence> => {
    const d = r.definition!.reveal();
    if (RESERVED.test(d.name)) throw new McpRefused("locked");
    const entry = claudeServerConfig(d);
    const live = await inventory();
    if (r.replace === undefined) {
      if (owned.has(d.name) || live.some((s) => s.name === d.name)) throw new McpRefused("exists");
    } else {
      // Replace binds to the seat's own entry in the scope Claude Code reports for it now.
      const target = o.row(r.replace);
      const current = live.filter((s) => s.name === d.name);
      if (!target || target.name !== d.name || !owned.has(d.name) || current.length !== 1 || current[0]!.scope !== target.scope)
        throw new McpRefused("stale-replace");
    }
    const next = new Map(owned).set(d.name, entry);
    const verdict = await send(r, next, d.name);
    if (verdict === "error") throw new McpRefused("field-unsupported");
    if (verdict !== "added" && verdict !== "added-failed") throw new Error("Claude Code did not say the server was added");
    // Registered, connected or not: the entry is the seat's now, so it stays in the set and can be removed.
    owned.set(d.name, entry);
    if (verdict === "added-failed") return { durable: "not-applicable", live: "proved", connection: "failed" };
    return { durable: "not-applicable", live: await liveState(d.name) === "proved" ? "proved" : "unknown" };
  };
  const remove = async (r: McpApplyRequest): Promise<McpEvidence> => {
    const target = o.row(r.resourceId!);
    if (!target) throw new McpRefused("not-found");
    if (RESERVED.test(target.name)) throw new McpRefused("locked");
    if (!owned.has(target.name)) throw new McpRefused("locked");
    const before = (await inventory()).filter((s) => s.name === target.name);
    if (before.length !== 1 || before[0]!.scope !== target.scope) throw new McpRefused("not-found");
    const next = new Map(owned);
    next.delete(target.name);
    // A refused remove keeps the entry, so the seat can still name it later. A silent one is unknown.
    const verdict = await send(r, next, target.name);
    if (verdict === "error") throw new McpRefused("field-unsupported");
    if (verdict !== "removed") throw new Error("Claude Code did not say the server was removed");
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
      // The lane gave this change up before it was handed over: no native call at all.
      if (r.expired()) throw new McpRefused("busy");
      if (r.persistence !== "session" || r.op === "enable" || r.op === "disable" || stale) throw new McpRefused("locked");
      if (o.exclusive && r.op === "create") throw new McpRefused("locked");
      return r.op === "create" ? create(r) : remove(r);
    },
  };
}
