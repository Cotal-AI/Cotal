/**
 * MCP changes on a Claude Code seat Cotal launches (SPEC 13.22, revision 17).
 *
 * Session (structured seat): Claude Code's control request `mcp_set_servers` replaces the set of
 * servers that request added earlier. The seat keeps that set, `owned`, in memory only, because the
 * next request must name it; nothing of it is written or logged. `owned` changes only after Claude
 * Code answers, and the answer's `added`, `removed` and `errors` decide the result for the named
 * server. A server in both `added` and `errors` is registered with its connection failed. After an
 * outcome Cotal cannot read, the seat refuses further session changes until it restarts, so no set
 * built from a stale `owned` is sent. A seat launched with exclusive MCP takes no server from Cloud.
 *
 * Saved (structured and interactive seats): the seat's own MCP file (`seat-mcp-file.ts`), which the
 * launch passes with `--mcp-config`. A saved change takes effect when Claude Code next starts. Only
 * entries of that file are changed, and a saved entry is removed by its live row, so one written in
 * this run is removable after the next start.
 *
 * A create whose name is live in any loaded scope needs `replace` aimed at an entry this seat owns in
 * the same persistence, or is refused. Reserved names are never touched. Enable and disable are not
 * offered: Claude Code keeps those per project. A stdio server has no working directory field. A
 * value holding `${` is refused because Claude Code would expand it. A reference is offered only for
 * a saved change and only to a variable of the seat's approved `spawn.env`, which the launch passes
 * to Claude Code.
 */
import type { McpChangeCell, McpDefinition, McpEvidence, McpPersistenceOffer, McpSlot, McpTemplate } from "@cotal-ai/core";
import { McpRefused, type McpApplyRequest, type McpDispatcher } from "@cotal-ai/connector-core";
import { seatMcpPrivate, writeSeatMcp } from "./seat-mcp-file.js";

const SESSION = { value: "session", effect: "now" } as const;
const SAVED = { value: "saved", effect: "next-start" } as const;
const NO_TOGGLE = "Claude Code keeps enable and disable per project, so they are not offered here";
const RESERVED = /^cotal(?:-|$)/;
const EXCLUSIVE = "This seat runs only the MCP servers its launch names (exclusive MCP), so saved servers are not offered";
const STALE = "An earlier change to this session's servers was not confirmed; restart the agent to change them again";
/** Scopes Claude Code reports for servers that come from somewhere other than a `--mcp-config` file. */
const NOT_A_SEAT_FILE = new Set(["user", "project", "local", "plugin", "managed", "enterprise", "claudeai", "sdk", "agent"]);

/** One row of the seat's live MCP inventory: its native name and scope. */
export interface LiveServer { readonly name: string; readonly scope: string; readonly status: string }

/** Claude Code's config for one definition. Refuses what Claude Code would rewrite, and a reference
 *  that `refs` does not hold. */
export function claudeServerConfig(d: McpDefinition, refs: ReadonlySet<string> = new Set()): Record<string, unknown> {
  const slot = (s: McpSlot): string => {
    if ("ref" in s) {
      if (!refs.has(s.ref)) throw new McpRefused("field-unsupported");
      return `\${${s.ref}}`;
    }
    if (s.value.includes("${")) throw new McpRefused("field-unsupported");
    return s.value;
  };
  const map = (m: Record<string, McpSlot> | undefined) => m && Object.fromEntries(Object.entries(m).map(([k, v]) => [k, slot(v)]));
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
  /** The structured seat's control request. Absent on an interactive seat: no session changes. */
  readonly ask?: (request: { subtype: string } & Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** The row of the seat's latest MCP view with this id, or undefined. */
  readonly row: (resourceId: string) => LiveServer | undefined;
  /** The seat's live MCP inventory now, or undefined when Claude Code did not report one. */
  readonly live: () => Promise<readonly LiveServer[] | undefined>;
  /** The seat's own MCP file and the variables a reference in it may name. Absent: no saved changes. */
  readonly saved?: { readonly path: string; readonly refs: ReadonlySet<string> };
  /** Why the seat has no seat file, shown on a cell that offers nothing. */
  readonly noSaved?: string;
  /** The seat runs only the servers its launch names: it takes no server added from Cloud. */
  readonly exclusive?: boolean;
}

/** The MCP dispatcher of a Claude Code seat. */
export function claudeMcp(o: ClaudeMcpOptions): McpDispatcher & { owned(): ReadonlySet<string> } {
  const owned = new Map<string, Record<string, unknown>>();
  const state = { stale: false };
  /** What this seat offers now: an exclusive seat nothing, and a stale one no session changes. */
  const offers = (): McpPersistenceOffer[] => o.exclusive ? [] : [...(o.ask && !state.stale ? [SESSION] : []), ...(o.saved ? [SAVED] : [])];
  const availability = (): McpTemplate["availability"] => offers().length ? "enabled"
    : { locked: o.exclusive ? EXCLUSIVE : state.stale ? STALE : o.noSaved ?? "This Claude Code has no seat file for saved servers" };
  const template = (transport: McpTemplate["transport"]): McpTemplate => ({ transport, persistence: offers(),
    fields: { cwd: false, env: transport === "stdio", headers: transport !== "stdio", ref: offers().some((p) => p.value === "saved") && (o.saved?.refs.size ?? 0) > 0 ? ["saved"] : [] },
    availability: availability() });
  const toggle = (op: "enable" | "disable"): McpChangeCell => ({ op, persistence: [], availability: { locked: NO_TOGGLE } });
  const inventory = async (): Promise<readonly LiveServer[]> => {
    const live = await o.live();
    if (live === undefined) throw new Error("Claude Code did not report its MCP servers");
    return live;
  };
  const session = o.ask ? sessionChanges(o.ask, owned, state, inventory, o.row) : undefined;
  const saved = o.saved ? savedChanges(o.saved, inventory, o.row) : undefined;
  return {
    owned: () => new Set(owned.keys()),
    cells: () => ({
      templates: [template("stdio"), template("http"), template("sse")],
      changes: [toggle("enable"), toggle("disable"), { op: "remove", persistence: offers(), availability: availability() }],
    }),
    async apply(r: McpApplyRequest): Promise<McpEvidence> {
      if (r.op === "enable" || r.op === "disable" || o.exclusive) throw new McpRefused("locked");
      if (r.persistence === "session" && state.stale) throw new McpRefused("locked");
      const cell = r.persistence === "session" ? session : saved;
      if (!cell) throw new McpRefused("locked");
      return r.op === "create" ? cell.create(r) : cell.remove(r);
    },
  };
}

type Cell = { create(r: McpApplyRequest): Promise<McpEvidence>; remove(r: McpApplyRequest): Promise<McpEvidence> };

function sessionChanges(ask: NonNullable<ClaudeMcpOptions["ask"]>, owned: Map<string, Record<string, unknown>>, state: { stale: boolean },
  inventory: () => Promise<readonly LiveServer[]>, row: ClaudeMcpOptions["row"]): Cell {
  /** Send the next set. The fence runs immediately before the control write: it reads the consent
   *  again for any set, since every set restarts the servers it names. Any outcome Cotal cannot read
   *  marks the seat stale. */
  const send = async (r: McpApplyRequest, next: Map<string, Record<string, unknown>>, name: string) => {
    if (state.stale) throw new McpRefused("locked");
    r.fence({ runs: next.size > 0 });
    try {
      const verdict = setServersVerdict(await ask({ subtype: "mcp_set_servers", servers: Object.fromEntries(next) }), name);
      if (verdict === "silent") state.stale = true;
      return verdict;
    } catch (e) {
      state.stale = true;
      throw e;
    }
  };
  const present = async (name: string): Promise<boolean | undefined> => {
    try { return (await inventory()).some((s) => s.name === name); } catch { return undefined; }
  };
  return {
    async create(r) {
      const d = r.definition!.reveal();
      if (RESERVED.test(d.name)) throw new McpRefused("locked");
      const entry = claudeServerConfig(d);
      const live = await inventory();
      if (r.replace === undefined) {
        if (owned.has(d.name) || live.some((s) => s.name === d.name)) throw new McpRefused("exists");
      } else {
        // Replace binds to the seat's own entry in the scope Claude Code reports for it now.
        const target = row(r.replace);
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
      return { durable: "not-applicable", live: await present(d.name) ? "proved" : "unknown" };
    },
    async remove(r) {
      const target = row(r.resourceId!);
      if (!target) throw new McpRefused("not-found");
      if (RESERVED.test(target.name) || !owned.has(target.name)) throw new McpRefused("locked");
      const before = (await inventory()).filter((s) => s.name === target.name);
      if (before.length !== 1 || before[0]!.scope !== target.scope) throw new McpRefused("not-found");
      const next = new Map(owned);
      next.delete(target.name);
      // A refused remove keeps the entry, so the seat can still name it later. A silent one is unknown.
      const verdict = await send(r, next, target.name);
      if (verdict === "error") throw new McpRefused("field-unsupported");
      if (verdict !== "removed") throw new Error("Claude Code did not say the server was removed");
      owned.delete(target.name);
      return { durable: "not-applicable", live: await present(target.name) === false ? "proved" : "unknown" };
    },
  };
}

function savedChanges(file: NonNullable<ClaudeMcpOptions["saved"]>, inventory: () => Promise<readonly LiveServer[]>, row: ClaudeMcpOptions["row"]): Cell {
  const busy = () => new McpRefused("busy");
  /** The entry of the seat file a row names: a row of a seat-file scope whose name the file holds. */
  const fileEntry = (target: LiveServer | undefined, names: Record<string, unknown>) =>
    target !== undefined && !NOT_A_SEAT_FILE.has(target.scope) && Object.hasOwn(names, target.name);
  const durable = (after: Record<string, unknown>, name: string, entry: Record<string, unknown> | undefined): McpEvidence => {
    if (!seatMcpPrivate(file.path)) return { durable: "unknown", live: "next-start" };
    const held = after[name];
    const proved = entry === undefined ? held === undefined : JSON.stringify(held) === JSON.stringify(entry);
    return { durable: proved ? "proved" : "unknown", live: "next-start" };
  };
  return {
    async create(r) {
      const d = r.definition!.reveal();
      if (RESERVED.test(d.name)) throw new McpRefused("locked");
      const entry = claudeServerConfig(d, file.refs);
      const live = await inventory();
      const after = writeSeatMcp(file.path, d.name, entry, (before) => {
        if (r.replace === undefined) {
          if (Object.hasOwn(before.servers, d.name) || live.some((s) => s.name === d.name)) throw new McpRefused("exists");
        } else {
          const target = row(r.replace);
          if (!target || target.name !== d.name || !fileEntry(target, before.servers)) throw new McpRefused("stale-replace");
        }
      }, () => r.fence({ runs: true }), busy);
      return durable(after.servers, d.name, entry);
    },
    async remove(r) {
      const target = row(r.resourceId!);
      if (!target) throw new McpRefused("not-found");
      if (RESERVED.test(target.name)) throw new McpRefused("locked");
      const after = writeSeatMcp(file.path, target.name, undefined, (before) => {
        if (!fileEntry(target, before.servers)) throw new McpRefused("locked");
      }, r.fence, busy);
      return durable(after.servers, target.name, undefined);
    },
  };
}
