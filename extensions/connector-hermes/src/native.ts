/**
 * The Hermes seat's native controls (SPEC 13.22, revision 11): the MCP servers, plugins and skills,
 * sessions, saved history, conversation points, session delegations and approval mode, read through the adapter's
 * typed `native` request (plugin/cotal/native.py), and on a managed profile the owner's rename,
 * archive and unarchive of one of the seat's own sessions.
 *
 * The adapter answers native coordinates. This side turns them into closed rows and mints every id
 * the mesh sees as a keyed hash, so a session id, a server's configuration or a path never leaves the
 * seat. A kind Hermes holds no confirmable state for is not served: accounts, rate limits, rules,
 * and hooks. Native actions do not edit an adopted profile.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  AGENT_NATIVE_HISTORY_TEXT_MAX, type NativeActionName, type NativeKind, type NativeRow, type NativeRows, type NativeScope,
} from "@cotal-ai/core";
import { NativeRefused, type NativeActRequest, type NativeDispatcher, type NativeReadPage, type NativeReadQuery } from "@cotal-ai/connector-core";
import { GatewayRefused, type BridgeServer } from "./bridge.js";

const KINDS: ReadonlySet<NativeKind> = new Set(["mcp", "extensions", "sessions", "history", "settings"]);
const TASK_STATES = ["running", "completed", "failed", "stopped", "unknown"] as const;
const WRITES: ReadonlySet<NativeActionName> = new Set(["session-rename", "session-archive", "session-unarchive"]);
const MCP_WRITES: ReadonlySet<NativeActionName> = new Set(["mcp-enable", "mcp-disable", "mcp-remove", "mcp-reconnect"]);
const MANAGED_WRITES = new Set([...WRITES, ...MCP_WRITES]);
/** A page stops short of the reply ceiling, so a page of long history rows still fits one reply. */
const PAGE_BYTES = 160 * 1024;
/** Hermes keeps a session title to this many characters. */
const TITLE_MAX = 100;

type Raw = Record<string, unknown>;
type SessionRow = NativeRows["sessions"];

/** A label of at most `max` code points with no control or format character, or `otherwise`. */
function label(value: unknown, otherwise: string, max = 120): string {
  if (typeof value !== "string") return otherwise;
  const out: string[] = [];
  for (const ch of value.trim()) {
    if (out.length === max) break;
    out.push(/[\p{C}\u2028\u2029]/u.test(ch) ? " " : ch);
  }
  return out.join("").replace(/\s+/g, " ").trim() || otherwise;
}

/** Epoch seconds as the endpoint's timestamp, or absent when Hermes gave none. */
function at(seconds: unknown): string | undefined {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? new Date(Math.round(seconds * 1000)).toISOString() : undefined;
}

/** History text: newlines kept, every other control, format or unpaired surrogate character a space,
 *  cut at the endpoint's bound and marked when longer. */
function historyText(value: unknown): { text: string; cut?: true } {
  if (typeof value !== "string") throw new Error("Hermes answered a history row without text");
  const points = Array.from(value).map((ch) => (ch !== "\n" && /[\p{C}\u2028\u2029]/u.test(ch) ? " " : ch));
  return points.length > AGENT_NATIVE_HISTORY_TEXT_MAX ? { text: points.slice(0, AGENT_NATIVE_HISTORY_TEXT_MAX).join(""), cut: true } : { text: points.join("") };
}

function list(data: Raw, what: string): Raw[] {
  if (!Array.isArray(data.rows)) throw new Error(`Hermes answered no ${what} list`);
  return data.rows as Raw[];
}

const TRANSPORTS = new Set(["stdio", "http", "sse"]);
const CONNECTIONS: Record<string, NativeRows["mcp"]["connection"]> = { connected: "connected", connecting: "connecting", failed: "failed", disabled: "disabled" };

/** Rows of `rows` from `position`, up to `limit` rows and {@link PAGE_BYTES}. */
function page(query: NativeReadQuery, snapshot: string, rows: readonly NativeRow[], base = 0): NativeReadPage {
  const start = query.position === undefined ? 0 : Number(query.position) - base;
  const items: NativeRow[] = [];
  let bytes = 0;
  for (let i = start; i < rows.length; i++) {
    bytes += Buffer.byteLength(JSON.stringify(rows[i])) + 1;
    if (items.length >= query.limit || (items.length > 0 && bytes > PAGE_BYTES)) return { snapshot, items, next: String(base + i) };
    items.push(rows[i]!);
  }
  return { snapshot, items };
}

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("base64url");

type Id = (...parts: string[]) => string;

function mcpRows(data: Raw, id: Id, scope: NativeScope, writable: boolean): NativeRows["mcp"][] {
  const client = data.client === true;
  return list(data, "MCP server").map((s): NativeRows["mcp"] => {
    const connection = (typeof s.status === "string" && CONNECTIONS[s.status]) || "unknown";
    const tools = connection === "connected" && Number.isInteger(s.tools) && (s.tools as number) >= 0 ? (s.tools as number) : undefined;
    return {
      id: id("mcp", String(s.key)), title: label(s.key, "MCP server"), scope,
      actions: client && writable ? mcpOffers(s.disabled !== true, connection) : [],
      ...(client ? {} : { description: "This Hermes has no MCP client installed, so it does not connect the server" }),
      origin: "configured", transport: typeof s.transport === "string" && TRANSPORTS.has(s.transport) ? (s.transport as "stdio" | "http" | "sse") : "other",
      connection, enabled: s.disabled !== true, ...(tools !== undefined ? { tools } : {}),
    };
  }).sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

function mcpOffers(enabled: boolean, connection: NativeRows["mcp"]["connection"]): NativeRows["mcp"]["actions"] {
  if (connection === "connecting") return [];
  return [
    { action: enabled ? "mcp-disable" : "mcp-enable", availability: "enabled" },
    { action: "mcp-remove", availability: "enabled" },
    ...(connection === "connected" ? [{ action: "mcp-reconnect", availability: "enabled" } as const] : []),
  ];
}

export async function writeMcp(live: NativeBridge, request: NativeActRequest, id: Id, held: NativeRows["mcp"] | undefined): Promise<void> {
  if (!held) throw new NativeRefused("the latest MCP view has no such server; read MCP again", "not-found");
  if (held.origin !== "configured") throw new NativeRefused("only a configured Hermes MCP server can be changed");
  const data = await live.ask("native", { kind: "mcp" });
  const row = mcpRows(data, id, "managed", true).find((row) => row.id === request.resourceId);
  const raw = list(data, "MCP server").find((server) => id("mcp", String(server.key)) === request.resourceId);
  if (!raw || typeof raw.key !== "string" || !row || row.origin !== "configured" || digest(row) !== digest(held) || !row.actions.some((o) => o.action === request.action))
    throw new NativeRefused("the MCP server changed; read it again");
  if (!live.idle?.()) throw new NativeRefused("wait for the gateway to finish its turn");
  let answer: Raw;
  try {
    answer = await live.ask("native_act", { action: request.action, key: raw.key, enabled: row.enabled });
  } catch (e) {
    if (e instanceof GatewayRefused) throw new NativeRefused(e.message, e.code);
    throw e;
  }
  const confirmed = request.action === "mcp-remove" ? answer.removed === true : request.action === "mcp-reconnect" ? answer.reconnected === true : answer.enabled === (request.action === "mcp-enable");
  if (!confirmed) throw new Error("Hermes did not confirm the MCP action");
}

function extensionRows(data: Raw, id: Id, scope: NativeScope): NativeRows["extensions"][] {
  return list(data, "extension").map((e): NativeRows["extensions"] => {
    const plugin = e.category === "plugin";
    const failed = plugin && e.enabled === false && e.loadFailed === true;
    const description = failed ? "Failed to load" : label(e.description, "", 240);
    const version = label(e.version, "", 80);
    return {
      id: id("extension", String(e.key)), title: label(e.name, plugin ? "Plugin" : "Skill"), scope, actions: [],
      ...(description ? { description } : {}), category: plugin ? "plugin" : "skill",
      ...(plugin && !failed ? { enabled: e.enabled === true } : {}),
      ...(e.category === "skill" && e.enabled === false ? { enabled: false } : {}),
      ...(plugin ? { origin: e.source === "bundled" ? "builtin" as const : "installed" as const } : {}),
      ...(plugin && version ? { version } : {}),
    };
  }).sort((a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

function settingRows(data: Raw, id: Id, scope: NativeScope): NativeRows["settings"][] {
  return list(data, "setting").map((s): NativeRows["settings"] => {
    if (s.setting === "auto-compression" && typeof s.value === "boolean" && scope === "managed") {
      return { id: id("setting", s.setting), title: "Automatic context compression", scope: "session", actions: [],
        setting: s.setting, value: s.value, editable: false };
    }
    if (s.setting !== "approval-mode" || typeof s.value !== "string" || !/^[a-z]{1,64}$/.test(s.value)) throw new Error("Hermes answered an unknown setting");
    return {
      id: id("setting", s.setting), title: "Command approvals", scope, actions: [],
      description: "How Hermes asks before a dangerous command, as the launch set it", setting: s.setting, value: s.value, editable: false,
    };
  });
}

function historyRows(data: Raw, id: Id, key: string): NativeRows["history"][] {
  return list(data, "history").map((m): NativeRows["history"] => {
    if (m.role !== "user" && m.role !== "assistant") throw new Error("Hermes answered a history row of another role");
    const when = at(m.at);
    return {
      id: id("history", key, String(m.key)), title: m.role === "user" ? "User message" : "Assistant message", scope: "session", actions: [],
      role: m.role, ...historyText(m.text), ...(when ? { at: when } : {}),
    };
  });
}

function checkpointsPage(query: NativeReadQuery, data: Raw, id: Id): NativeReadPage {
  const session = data.session;
  const entries = list(data, "checkpoint");
  if (session === null && entries.length === 0) return page(query, digest(["checkpoints", null]), []);
  if (typeof session !== "string" || !session || session.length > 128 || entries.length > 256)
    throw new Error("Hermes answered an invalid checkpoint snapshot");
  const seen = new Set<string>();
  const sessionId = id("session", session);
  const rows = entries.map((entry): NativeRows["checkpoints"] => {
    if (typeof entry?.key !== "string" || !/^[1-9][0-9]{0,18}$/.test(entry.key) || seen.has(entry.key))
      throw new Error("Hermes answered a malformed or duplicate checkpoint");
    seen.add(entry.key);
    return { id: id("checkpoint", session, entry.key), title: "Conversation point", scope: "session", checkpointType: "conversation", sessionId, actions: [] };
  });
  return page(query, digest(["checkpoints", sessionId, rows]), rows);
}

function tasksPage(query: NativeReadQuery, data: Raw, id: Id): NativeReadPage {
  const session = data.session;
  const entries = list(data, "delegation");
  if (session === null && entries.length === 0) return page(query, digest(["tasks", null]), []);
  if (typeof session !== "string" || !session || session.length > 128 || entries.length > 128)
    throw new Error("Hermes answered an invalid delegation snapshot");
  const rows = new Map<string, NativeRows["tasks"]>();
  for (const entry of entries) {
    const state = TASK_STATES.find((value) => value === entry?.state);
    if (!state || typeof entry?.key !== "string" || !entry.key || entry.key.length > 128 || rows.has(entry.key))
      throw new Error("Hermes answered a malformed or duplicate delegation");
    rows.set(entry.key, { id: id("task", session, entry.key), title: "Background delegation", scope: "session", taskType: "background", state, actions: [] });
  }
  const sorted = [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
  return page(query, digest(["tasks", id("session", session), sorted]), sorted);
}

function mcpControl(bridge: () => NativeBridge | undefined, id: Id, scope: NativeScope) {
  let latest = new Map<string, NativeRows["mcp"]>();
  return {
    async read(query: NativeReadQuery): Promise<NativeReadPage> {
      const live = bridge();
      if (!live) throw new Error("the Hermes bridge is not started");
      const rows = mcpRows(await live.ask("native", { kind: "mcp" }), id, scope, scope === "managed" && live.nativeMcpWrites === true);
      // The lookup changes only once the lane admits this page.
      const commit = (): void => { latest = new Map(rows.map((row) => [row.id, row])); };
      return { ...page(query, digest(["mcp", rows]), rows), commit };
    },
    async act(live: NativeBridge, request: NativeActRequest): Promise<void> {
      await writeMcp(live, request, id, latest.get(request.resourceId));
    },
  };
}

/** The seat's native dispatcher. `bridge` is read at each call. `managedProfile` says the gateway runs
 *  the profile the launch wrote, the only one whose sessions the owner may rename or archive. */
type NativeBridge = Pick<BridgeServer, "ask"> & Partial<Pick<BridgeServer, "idle" | "nativeCheckpoints" | "nativeTasks" | "nativeMcpWrites" | "watchCheckpoints">>;

/** The session rows one `sessions` read answers with, keyed by the id this dispatcher issues for
 *  each. Pure over its arguments: what a row looks like depends on the session and on whether the
 *  launch wrote this profile, never on the dispatcher's own state. */
function sessionRowsOf(data: Raw, id: Id, scope: NativeScope, managedProfile: boolean): Map<string, { key: string; row: SessionRow }> {
  const out = new Map<string, { key: string; row: SessionRow }>();
  for (const s of list(data, "session")) {
    if (typeof s.key !== "string" || !s.key) throw new Error("Hermes answered a session without its id");
    const archived = s.archived === true;
    const current = s.current === true;
    const actions: SessionRow["actions"] = !managedProfile ? [] : archived
      ? [{ action: "session-rename", availability: "enabled" }, { action: "session-unarchive", availability: "enabled" }]
      : [{ action: "session-rename", availability: "enabled" }, current
        ? { action: "session-archive", availability: "locked", reason: "the operator chat runs this session now" }
        : { action: "session-archive", availability: "enabled" }];
    const updatedAt = at(s.updatedAt);
    const rid = id("session", s.key);
    out.set(rid, {
      key: s.key,
      row: {
        id: rid, title: label(s.title, "Hermes session"), scope, actions,
        state: archived ? "archived" : current ? "active" : "saved",
        ...(current ? { current: true as const } : {}), ...(updatedAt ? { updatedAt } : {}),
      },
    });
  }
  return out;
}

export function hermesNative(bridge: () => NativeBridge | undefined, opts: { managedProfile?: boolean; connected?: boolean } = {}): NativeDispatcher {
  const salt = randomBytes(32);
  const id: Id = (...parts) => createHmac("sha256", salt).update(JSON.stringify(parts)).digest("base64url");
  const scope: NativeScope = opts.managedProfile ? "managed" : "profile";
  /** The native session behind each session id the latest sessions read issued, and its row. */
  let sessions = new Map<string, { key: string; row: SessionRow }>();
  const mcp = mcpControl(bridge, id, scope);
  let notify: (() => void) | undefined;

  const ask = async (request: "native" | "native_act", args: Raw): Promise<Raw> => {
    const live = bridge();
    if (!live) throw new Error("the Hermes bridge is not started");
    return live.ask(request, args);
  };

  const sessionRows = (data: Raw) => sessionRowsOf(data, id, scope, opts.managedProfile === true);

  const readers: Record<string, (query: NativeReadQuery) => Promise<NativeReadPage>> = {
    mcp: mcp.read,
    async extensions(query) {
      const rows = extensionRows(await ask("native", { kind: "extensions" }), id, scope);
      return page(query, digest(["extensions", rows]), rows);
    },
    async sessions(query) {
      const read = sessionRows(await ask("native", { kind: "sessions" }));
      const rows = [...read.values()].map((s) => s.row);
      // The lookup changes only once the lane admits this page.
      const commit = (): void => {
        if (query.position === undefined) sessions = read;
        else for (const [k, v] of read) sessions.set(k, v);
      };
      return { ...page(query, digest(["sessions", rows]), rows), commit };
    },
    async history(query) {
      const owned = query.resourceId === undefined ? undefined : sessions.get(query.resourceId);
      if (!owned) throw new Error("read sessions first: the history names no session of the latest view");
      const offset = query.position === undefined ? 0 : Number(query.position);
      const data = await ask("native", { kind: "history", key: owned.key, offset, limit: query.limit });
      const total = data.total;
      if (!Number.isInteger(total) || typeof data.version !== "string") throw new Error("Hermes answered a history page without its size");
      const rows = historyRows(data, id, owned.key);
      const snapshot = digest(["history", owned.key, data.version]);
      const out = page({ ...query, position: String(offset) }, snapshot, rows, offset);
      if (out.next === undefined && offset + rows.length < (total as number)) return { ...out, next: String(offset + rows.length) };
      return out;
    },
    async checkpoints(query) {
      const live = bridge();
      if (!opts.managedProfile || !live?.nativeCheckpoints || !live.idle?.())
        throw new Error("the Hermes adapter has no idle session for checkpoints");
      const data = await live.ask("native", { kind: "checkpoints" });
      if (bridge() !== live || !live.nativeCheckpoints || !live.idle?.())
        throw new Error("the Hermes adapter changed during the checkpoint read");
      return checkpointsPage(query, data, id);
    },
    async tasks(query) {
      const live = bridge();
      if (!opts.managedProfile || !live?.nativeTasks) throw new Error("the Hermes adapter does not serve tasks");
      const data = await live.ask("native", { kind: "tasks" });
      if (bridge() !== live || !live.nativeTasks) throw new Error("the Hermes adapter changed during the task read");
      return tasksPage(query, data, id);
    },
    async settings(query) {
      const rows = settingRows(await ask("native", { kind: "settings" }), id, scope);
      return page(query, digest(["settings", rows]), rows);
    },
  };

  async function act(request: NativeActRequest): Promise<{ status: "applied" }> {
    const live = bridge();
    if (opts.managedProfile && live?.nativeMcpWrites && MCP_WRITES.has(request.action)) {
      if (!live.idle?.()) throw new NativeRefused("wait for the gateway to finish its turn");
      await mcp.act(live, request);
      notify?.();
      return { status: "applied" };
    }
    if (!opts.managedProfile || !WRITES.has(request.action)) throw new NativeRefused("this seat does not carry out that action", "unimplemented");
    const held = sessions.get(request.resourceId);
    if (!held) throw new NativeRefused("the latest sessions view has no such session; read sessions again", "not-found");
    if (!live?.idle?.()) throw new NativeRefused("wait for the gateway to finish its turn");
    let title: string | undefined;
    if (request.action === "session-rename") {
      title = request.args.title as string;
      if (label(title, "", TITLE_MAX + 1) !== title || Array.from(title).length > TITLE_MAX)
        throw new NativeRefused(`use a title of at most ${TITLE_MAX} characters without control characters or edge spaces`, "bad-request");
      if (title.startsWith("/") || title.includes("://"))
        throw new NativeRefused("use a plain session title, not a slash command or a URL", "bad-request");
    }
    // The row the owner saw must still be Hermes's: a change no read noticed makes the request stale.
    const now = sessionRows(await ask("native", { kind: "sessions" })).get(request.resourceId);
    if (!now || JSON.stringify(now.row) !== JSON.stringify(held.row)) throw new NativeRefused("the session changed since it was read; read sessions again");
    const archived = request.action === "session-archive";
    let answer: Raw;
    try {
      answer = await ask("native_act", title !== undefined ? { action: "rename", key: held.key, title } : { action: "archive", key: held.key, archived });
    } catch (e) {
      if (e instanceof GatewayRefused) throw new NativeRefused(e.message, e.code);
      throw e;
    }
    // Applied means Hermes holds the new value: its own read after the write says so.
    const confirmed = title !== undefined ? answer.title === title : answer.archived === archived;
    if (!confirmed) throw new Error(`Hermes did not confirm the ${request.action}`);
    notify?.();
    return { status: "applied" };
  }

  return {
    get kinds() {
      if (opts.connected) return new Set<NativeKind>(["sessions", "history"]);
      const live = opts.managedProfile ? bridge() : undefined;
      if (!live) return KINDS;
      const kinds = new Set(KINDS);
      if (live.nativeTasks) kinds.add("tasks");
      if (live.nativeCheckpoints) kinds.add("checkpoints");
      return kinds;
    },
    get actions() { return opts.managedProfile ? (bridge()?.nativeMcpWrites ? MANAGED_WRITES : WRITES) : undefined; },
    ...(opts.managedProfile ? { act } : {}),
    watchNative(changed) {
      notify = changed;
      if (opts.managedProfile) bridge()?.watchCheckpoints?.(changed);
    },
    read(query) {
      if (opts.connected && query.kind !== "sessions" && query.kind !== "history")
        return Promise.reject(new Error("the connected Hermes chat does not serve this kind"));
      const reader = readers[query.kind];
      if (!reader) return Promise.reject(new Error(`Hermes does not serve ${query.kind}`));
      return reader(query);
    },
  };
}
