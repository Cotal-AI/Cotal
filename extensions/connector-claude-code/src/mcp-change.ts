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
 * Saved (structured and interactive seats): the seat MCP file (`seat-mcp-file.ts`), Cotal's record
 * of what the owner saved. The next launch checks each entry again and passes Claude Code a copy of
 * what passed (`seat-mcp-launch.ts`). A saved replace or remove targets a saved row of the view
 * (`seat-mcp-rows.ts`), never a live one. A saved create is offered only while the seat can read
 * Claude Code's complete live inventory, and refuses a name the file, that inventory or the launch
 * holds; a session create refuses a name the file holds.
 *
 * Reserved names are never touched. Enable and disable are not offered: Claude Code keeps those per
 * project. A stdio server has no working directory field. A value holding `${` is refused because
 * Claude Code would expand it. A reference is offered only for a saved change, and only to a
 * variable the launch passes to Claude Code under that spelling.
 */
import type { McpChangeCell, McpEvidence, McpPersistenceOffer, McpTemplate } from "@cotal-ai/core";
import { McpRefused, type McpApplyRequest, type McpDispatcher } from "@cotal-ai/connector-core";
import { LAUNCH_CONFIG_SCOPE, RESERVED, claudeServerConfig } from "./claude-mcp-config.js";
import { SeatMcpUnsafe, readSeatMcp, writeSeatMcp, type SeatMcpSnapshot } from "./seat-mcp-file.js";
import type { SeatMcpReport } from "./seat-mcp-launch.js";
import type { SavedServer } from "./seat-mcp-rows.js";

export { claudeServerConfig } from "./claude-mcp-config.js";

const SESSION = { value: "session", effect: "now" } as const;
const SAVED = { value: "saved", effect: "next-start" } as const;
const NO_TOGGLE = "Claude Code keeps enable and disable per project, so they are not offered here";
const EXCLUSIVE = "This seat runs only the MCP servers its launch names (exclusive MCP), so saved servers are not offered";
const STALE = "An earlier change to this session's servers was not confirmed; restart the agent to change them again";
const NO_FILE = "This Claude Code has no seat file for saved servers";
const INCOMPLETE = "Claude Code does not list all of this session's MCP servers now, so a saved server cannot be added";

/** One row of the seat's live MCP inventory: its native name and scope. */
export interface LiveServer { readonly name: string; readonly scope: string; readonly status: string }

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

/** The seat file as a change sees it. */
export interface SavedFile {
  readonly path: string;
  readonly refs: ReadonlySet<string>;
  /** What this start's launch found. Without it, a saved create is refused. */
  readonly report?: SeatMcpReport;
}

export interface ClaudeMcpOptions {
  /** The structured seat's control request. Absent on an interactive seat: no session changes. */
  readonly ask?: (request: { subtype: string } & Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** The live row of the seat's latest MCP view with this id, or undefined. */
  readonly row: (resourceId: string) => LiveServer | undefined;
  /** The saved row of the seat's latest MCP view with this id, or undefined. */
  readonly savedRow?: (resourceId: string) => SavedServer | undefined;
  /** The seat's complete live MCP inventory now, or undefined when Claude Code did not report all of it. */
  readonly live: () => Promise<readonly LiveServer[] | undefined>;
  /** Whether the seat's last read of Claude Code's live inventory was complete. Absent: it was not, so
   *  no saved create is offered. */
  readonly complete?: () => boolean;
  /** The seat file. Absent: no saved changes. */
  readonly saved?: SavedFile;
  /** Why the seat has no seat file, shown on a cell that offers nothing. */
  readonly noSaved?: string;
  /** The seat runs only the servers its launch names: it takes no server added from Cloud. */
  readonly exclusive?: boolean;
}

/** The MCP dispatcher of a Claude Code seat. */
export function claudeMcp(o: ClaudeMcpOptions): McpDispatcher & { owned(): ReadonlySet<string> } {
  const owned = new Map<string, Record<string, unknown>>();
  const state = { stale: false };
  const session = (): McpPersistenceOffer[] => (o.ask && !state.stale && !o.exclusive ? [SESSION] : []);
  const savedRemove = (): McpPersistenceOffer[] => (o.saved && !o.exclusive ? [SAVED] : []);
  const savedCreate = (): McpPersistenceOffer[] => (o.complete?.() ?? false) ? savedRemove() : [];
  const locked = (fallback?: string): McpTemplate["availability"] =>
    ({ locked: o.exclusive ? EXCLUSIVE : state.stale ? STALE : fallback ?? o.noSaved ?? NO_FILE });
  const template = (transport: McpTemplate["transport"]): McpTemplate => {
    const offers = [...session(), ...savedCreate()];
    const refs = savedCreate().length > 0 && (o.saved?.refs.size ?? 0) > 0;
    return { transport, persistence: offers, fields: { cwd: false, env: transport === "stdio", headers: transport !== "stdio", ref: refs ? ["saved"] : [] },
      availability: offers.length ? "enabled" : locked(o.saved && !o.exclusive ? INCOMPLETE : undefined) };
  };
  const toggle = (op: "enable" | "disable"): McpChangeCell => ({ op, persistence: [], availability: { locked: NO_TOGGLE } });
  const inventory = async (): Promise<readonly LiveServer[]> => {
    const live = await o.live();
    if (live === undefined) throw new Error("Claude Code did not report its MCP servers");
    return live;
  };
  const sessionCell = o.ask ? sessionChanges(o.ask, owned, state, inventory, o.row, o.saved) : undefined;
  const savedCell = o.saved ? savedChanges(o.saved, o.live, o.savedRow ?? (() => undefined)) : undefined;
  return {
    owned: () => new Set(owned.keys()),
    cells: () => {
      const removes = [...session(), ...savedRemove()];
      return {
        templates: [template("stdio"), template("http"), template("sse")],
        changes: [toggle("enable"), toggle("disable"), { op: "remove", persistence: removes, availability: removes.length ? "enabled" : locked() }],
      };
    },
    async apply(r: McpApplyRequest): Promise<McpEvidence> {
      // The lane gave this change up before it was handed over: no native call at all.
      if (r.expired()) throw new McpRefused("busy");
      if (r.op === "enable" || r.op === "disable" || o.exclusive) throw new McpRefused("locked");
      if (r.persistence === "session" && state.stale) throw new McpRefused("locked");
      if (r.persistence === "saved" && r.op === "create" && savedCreate().length === 0) throw new McpRefused("locked");
      const cell = r.persistence === "session" ? sessionCell : savedCell;
      if (!cell) throw new McpRefused("locked");
      return r.op === "create" ? cell.create(r) : cell.remove(r);
    },
  };
}

type Cell = { create(r: McpApplyRequest): Promise<McpEvidence>; remove(r: McpApplyRequest): Promise<McpEvidence> };

/** The names the seat file holds now; an unsafe file refuses the change. */
function fileNames(file: SavedFile | undefined): ReadonlySet<string> {
  if (!file) return new Set();
  try { return new Set(Object.keys(readSeatMcp(file.path).servers)); } catch { throw new McpRefused("locked"); }
}

function sessionChanges(ask: NonNullable<ClaudeMcpOptions["ask"]>, owned: Map<string, Record<string, unknown>>, state: { stale: boolean },
  inventory: () => Promise<readonly LiveServer[]>, row: ClaudeMcpOptions["row"], file: SavedFile | undefined): Cell {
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
      // A saved entry reserves its name, loaded or not.
      if (fileNames(file).has(d.name)) throw new McpRefused("exists");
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


function savedChanges(file: SavedFile, live: ClaudeMcpOptions["live"], savedRow: NonNullable<ClaudeMcpOptions["savedRow"]>): Cell {
  const hooks = (fence: () => void, check: (before: SeatMcpSnapshot) => void) =>
    ({ check, fence, busy: () => new McpRefused("busy"), full: () => new McpRefused("full") });
  /** Run a write; a store or file that fails its checks refuses with nothing written. */
  const write = (name: string, entry: Record<string, unknown> | undefined, h: ReturnType<typeof hooks>) => {
    try { return writeSeatMcp(file.path, name, entry, h); } catch (e) {
      if (e instanceof SeatMcpUnsafe) throw new McpRefused("locked");
      throw e;
    }
  };
  /** Whether the live inventory leaves `name` free for this seat's saved entry. Only this start's own
   *  copy of the entry may hold it, and only when replacing. */
  const liveAllows = (inventory: readonly LiveServer[], name: string, replacing: boolean): boolean => {
    const rows = inventory.filter((s) => s.name === name);
    if (rows.length === 0) return true;
    const own = file.report?.entries[name];
    return replacing && own !== undefined && "passed" in own && rows.every((s) => s.scope === LAUNCH_CONFIG_SCOPE);
  };
  return {
    async create(r) {
      const d = r.definition!.reveal();
      if (RESERVED.test(d.name)) throw new McpRefused("locked");
      const declared = file.report?.operator;
      if (!declared) throw new McpRefused("locked");
      if (declared.includes(d.name)) throw new McpRefused("exists");
      const entry = claudeServerConfig(d, file.refs);
      // A create that cannot read Claude Code's complete list writes nothing.
      let inventory: readonly LiveServer[] | undefined;
      try { inventory = await live(); } catch { inventory = undefined; }
      if (inventory === undefined) throw new McpRefused("locked");
      const target = r.replace === undefined ? undefined : savedRow(r.replace);
      if (r.replace !== undefined && (!target || target.name !== d.name)) throw new McpRefused("stale-replace");
      if (!liveAllows(inventory, d.name, target !== undefined)) throw new McpRefused(target ? "stale-replace" : "exists");
      const done = write(d.name, entry, hooks(() => r.fence({ runs: true }), (before) => {
        if (target) {
          if (before.digest !== target.digest || !Object.hasOwn(before.servers, d.name)) throw new McpRefused("stale-replace");
        } else if (Object.hasOwn(before.servers, d.name)) throw new McpRefused("exists");
      }));
      const held = done.after && Object.hasOwn(done.after.servers, d.name) ? done.after.servers[d.name] : undefined;
      return { durable: held !== undefined && JSON.stringify(held) === JSON.stringify(entry) ? "proved" : "unknown", live: "next-start" };
    },
    async remove(r) {
      const target = savedRow(r.resourceId!);
      if (!target) throw new McpRefused("not-found");
      if (RESERVED.test(target.name)) throw new McpRefused("locked");
      const done = write(target.name, undefined, hooks(r.fence, (before) => {
        if (before.digest !== target.digest) throw new McpRefused("stale");
        if (!Object.hasOwn(before.servers, target.name)) throw new McpRefused("not-found");
      }));
      return { durable: done.after && !Object.hasOwn(done.after.servers, target.name) ? "proved" : "unknown", live: "next-start" };
    },
  };
}
