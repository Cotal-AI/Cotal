import { createHash, createHmac, randomBytes } from "node:crypto";
import { AGENT_NATIVE_COUNT_MAX, type NativeActionName, type NativeKind, type NativeMcpConnection, type NativeMcpTransport, type NativeRow } from "@cotal-ai/core";
import { NativeRefused, type NativeDispatcher, type NativeReadPage, type NativeReadQuery } from "@cotal-ai/connector-core";
import type { AskClaude } from "./claude-initialize.js";
import { CLAUDE_EFFORT_LEVELS } from "./models.js";
import { readMode } from "./structured-launch.js";
import type { structuredExtensions } from "./structured-extensions.js";
import { claudeHookRows, claudeRuleRows } from "./structured-policy-rows.js";
import type { StructuredSessionReads } from "./structured-session-reads.js";
import type { structuredTasks } from "./structured-tasks.js";
import { record } from "./structured-transport.js";
import type { LiveServer } from "./mcp-change.js";
import { savedMcpRows, type SavedServer } from "./seat-mcp-rows.js";
import type { SeatMcpReport } from "./seat-mcp-launch.js";

const READ_KINDS: ReadonlySet<NativeKind> = new Set(["mcp", "settings", "rules", "hooks"]);
const MAX_ROWS = 4096;
const DISPLAY_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,119}$/u;

function connection(status: unknown): NativeMcpConnection {
  switch (status) {
    case "connected": case "connecting": case "disconnected": case "failed": case "needs-auth": case "disabled": return status;
    case "pending": return "connecting";
    default: return "unknown";
  }
}

function transport(value: unknown): NativeMcpTransport {
  switch (value) {
    case "stdio": case "http": case "sse": case "sdk": return value;
    default: return "other";
  }
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= AGENT_NATIVE_COUNT_MAX;
}

/** The MCP servers a `mcp_status` reply lists, with their native scope, or undefined when the reply
 *  carries no inventory or any entry is malformed. A missing or damaged inventory is never read as one
 *  that lacks a server. */
export function mcpInventory(reply: Record<string, unknown>): LiveServer[] | undefined {
  if (!Array.isArray(reply.mcpServers) || reply.mcpServers.length > MAX_ROWS) return undefined;
  const out: LiveServer[] = [];
  for (const v of reply.mcpServers) {
    const row = record(v);
    if (!row || typeof row.name !== "string") return undefined;
    out.push({ name: row.name, scope: scopeKey(row), status: typeof row.status === "string" ? row.status : "unknown" });
  }
  return out;
}

/** The native scope of an inventory row: its `source`, else its `scope`. */
function scopeKey(row: Record<string, unknown>): string {
  return typeof row.source === "string" ? row.source : typeof row.scope === "string" ? row.scope : "unknown";
}

function mcpRows(reply: Record<string, unknown>, salt: Buffer, names?: Map<string, LiveServer>): NativeRow[] {
  const servers = reply.mcpServers;
  if (!Array.isArray(servers) || servers.length > MAX_ROWS) throw new Error("Claude Code did not report a bounded MCP inventory.");
  const seen = new Set<string>();
  return servers.flatMap((value): NativeRow[] => {
    const row = record(value);
    if (!row || typeof row.name !== "string" || !DISPLAY_NAME.test(row.name)) return [];
    const scope = scopeKey(row);
    // Rows are keyed by name and scope, so a same-name server in another scope is its own row.
    if (seen.has(`${scope}\0${row.name}`)) return [];
    seen.add(`${scope}\0${row.name}`);
    // The row id binds the native scope, so a same-name server in another scope is another row.
    const id = rowId(salt, "mcp", `${scope}\0${row.name}`);
    names?.set(id, { name: row.name, scope, status: typeof row.status === "string" ? row.status : "unknown" });
    const status = connection(row.status);
    // Claude's server configuration can carry URLs, local paths and environment variables.
    // Project its transport only, and never include raw errors or tool descriptors.
    return [{ id, title: row.name, scope: nativeScope(scope), actions: [], origin: "configured",
      transport: transport(record(row.config)?.type), connection: status,
      ...(status === "connected" && Array.isArray(row.tools) && count(row.tools.length) ? { tools: row.tools.length } : {}) }];
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function byId(a: NativeRow, b: NativeRow): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function nativeScope(scope: string): NativeRow["scope"] {
  switch (scope) {
    case "user": return "profile";
    case "project": case "local": return "project";
    case "managed": case "enterprise": return "managed";
    default: return "session";
  }
}

const EFFECTIVE_BOOLS = [
  ["autoMemoryEnabled", "auto-memory", "Auto memory"],
  ["showTurnDuration", "show-turn-duration", "Show turn duration"],
  ["spinnerTipsEnabled", "spinner-tips", "Spinner tips"],
] as const;

function settingsRows(reply: Record<string, unknown>, permissionMode: unknown, salt: Buffer, folderSettings?: false): NativeRow[] {
  const applied = record(reply.applied);
  if (!applied) throw new Error("Claude Code did not report its applied settings.");
  const items: NativeRow[] = [];
  const mode = readMode(permissionMode);
  if (mode) items.push({ id: rowId(salt, "settings", "permission-mode"), title: "Permission mode", scope: "session", actions: [],
    setting: "permission-mode", value: mode, editable: false });
  if (folderSettings === false) items.push({ id: rowId(salt, "settings", "folder-settings"), title: "This folder's own settings", scope: "project", actions: [],
    setting: "folder-settings", value: false, editable: false });
  const { effort } = applied;
  if (typeof effort === "string" && CLAUDE_EFFORT_LEVELS.includes(effort)) {
    items.push({ id: rowId(salt, "settings", "effort"), title: "Effort", scope: "session", actions: [], setting: "effort", value: effort, editable: false });
  }
  return [...items, ...preferenceRows(record(reply.effective), salt)];
}

/** Selected merged preferences of the session. The merged values describe this session and do not
 *  identify a writable source file. */
export function preferenceRows(effective: Record<string, unknown> | undefined, salt: Buffer): NativeRow[] {
  const items: NativeRow[] = [];
  for (const [field, setting, title] of EFFECTIVE_BOOLS) {
    const value = effective?.[field];
    if (typeof value === "boolean") items.push({ id: rowId(salt, "settings", setting), title, scope: "session", actions: [], setting, value, editable: false });
  }
  const channel = effective?.autoUpdatesChannel;
  if (channel === "stable" || channel === "latest") items.push({ id: rowId(salt, "settings", "update-channel"), title: "Update channel",
    scope: "session", actions: [], setting: "update-channel", value: channel, editable: false });
  return items;
}

export function rowId(salt: Buffer, kind: NativeKind, key: string): string {
  return createHmac("sha256", salt).update(kind).update("\0").update(key).digest("base64url");
}

export function nativePage(query: NativeReadQuery, items: readonly NativeRow[]): NativeReadPage {
  const offset = query.position === undefined ? 0 : Number(query.position);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid Claude Code native read position.");
  const end = offset + query.limit;
  return { snapshot: createHash("sha256").update(JSON.stringify(items)).digest("base64url"), items: items.slice(offset, end),
    ...(end < items.length ? { next: String(end) } : {}) };
}

/** Read effective state from the running binary, stop a confirmed live background command, and
 *  rename the seat's own session. */
export function structuredNative(ask: AskClaude, permissionMode: () => unknown, sessions?: StructuredSessionReads,
  extensions?: ReturnType<typeof structuredExtensions>, tasks?: ReturnType<typeof structuredTasks>,
  savedFile?: { path: string; report?: SeatMcpReport }, folderSettings?: false): NativeDispatcher & {
  changed(): void; mcpRow(id: string): LiveServer | undefined; savedRow(id: string): SavedServer | undefined;
  mcpLive(): Promise<LiveServer[] | undefined>; mcpComplete(): boolean;
} {
  const salt = randomBytes(32);
  // Whether the last `mcp_status` read returned an inventory list; saved create needs it.
  let complete = false;
  let mcpIds = new Map<string, LiveServer>();
  let savedIds = new Map<string, SavedServer>();
  let notify: (() => void) | undefined;
  const kinds = new Set(READ_KINDS);
  if (sessions) { kinds.add("sessions"); kinds.add("history"); kinds.add("checkpoints"); }
  if (tasks) kinds.add("tasks");
  const actions = new Set<NativeActionName>([...(tasks ? ["task-stop" as const] : []), ...(sessions ? ["session-rename" as const] : [])]);
  const writes: Pick<NativeDispatcher, "actions" | "act"> = actions.size ? {
    actions,
    async act(request, settle) {
      if (request.action === "task-stop" && tasks) return tasks.stop(request.resourceId, (taskId) => ask({ subtype: "stop_task", task_id: taskId }), settle);
      if (request.action === "session-rename" && sessions) {
        return sessions.rename(request.resourceId, typeof request.args.title === "string" ? request.args.title : "", ask, settle);
      }
      throw new NativeRefused("This action is not supported.", "unimplemented");
    },
  } : {};
  return { ...writes, get kinds() { return extensions?.items ? new Set<NativeKind>([...kinds, "extensions"]) : kinds; },
    changed() { notify?.(); },
    mcpRow: (id) => mcpIds.get(id),
    savedRow: (id) => savedIds.get(id),
    mcpComplete: () => complete,
    async mcpLive() {
      let inventory: LiveServer[] | undefined;
      try { inventory = mcpInventory(await ask({ subtype: "mcp_status" })); } catch { inventory = undefined; }
      complete = inventory !== undefined;
      return inventory;
    },
    watchNative(changed) { notify = changed; extensions?.watch(changed); tasks?.watch(changed); }, async read(query) {
    let items: NativeRow[];
    let commit: (() => void) | undefined;
    switch (query.kind) {
      case "mcp": {
        // The id maps are built from this read and swapped in whole once the lane admits its page, so
        // a read in flight or refused never leaves them empty, half-filled or older than the view.
        const next = new Map<string, LiveServer>();
        const nextSaved = new Map<string, SavedServer>();
        // Saved rows come from the file even when Claude Code gives no live list now.
        let live: NativeRow[];
        try {
          const reply = await ask({ subtype: "mcp_status" });
          live = mcpRows(reply, salt, next);
          complete = mcpInventory(reply) !== undefined;
        } catch (e) {
          complete = false;
          if (!savedFile) throw e;
          live = [];
        }
        items = live;
        if (savedFile) items = [...items, ...savedMcpRows(savedFile, [...next.values()], salt, nextSaved)].sort(byId);
        commit = () => { mcpIds = next; savedIds = nextSaved; };
        break;
      }
      case "settings": items = settingsRows(await ask({ subtype: "get_settings" }), await permissionMode(), salt, folderSettings); break;
      case "rules": items = claudeRuleRows(await ask({ subtype: "list_permission_rules" }), (key) => rowId(salt, "rules", key)); break;
      case "hooks": items = claudeHookRows(await ask({ subtype: "get_hooks_listing" }), (key) => rowId(salt, "hooks", key)); break;
      case "extensions": {
        if (!extensions?.items) throw new Error("Claude Code has not reported its session extensions.");
        items = extensions.items.map((row) => ({ ...row, id: rowId(salt, "extensions", `${row.category}\0${row.title}`) }))
          .sort((a, b) => a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        break;
      }
      case "tasks":
        if (!tasks?.items) throw new Error("Claude Code did not report a bounded background task view.");
        return nativePage(query, tasks.items);
      case "sessions": case "history": case "checkpoints":
        if (sessions) return sessions.read(query);
        throw new Error("Claude Code does not serve that native read.");
      default: throw new Error("Claude Code does not serve that native read.");
    }
    const out = nativePage(query, items);
    return commit ? { ...out, commit } : out;
  } };
}
