/**
 * The native controls of a personal Codex conversation the person opened themselves (SPEC 13.22,
 * revision 11). The Cotal server the conversation loaded does not own the thread: it reaches Codex
 * only through a second `codex app-server` on the person's own CODEX_HOME (native-queue.ts
 * `CodexController`), which has not loaded the thread.
 *
 * Reads: only what Codex answers from its store (codex-cli 0.173.0): the conversation's own session
 * and the saved and archived sessions of its directory (`thread/read`, `thread/list`), a listed
 * session's history (`thread/items/list`), the account without a token refresh (`account/read`), rate
 * limits (`account/rateLimits/read`), and settings (`config/read`).
 *
 * Actions: `session-archive` of another saved session of the directory and `session-unarchive` of an
 * archived one, `thread/archive` and `thread/unarchive`. Both take Codex's cross-process writer lock
 * for the thread and refuse one another process writes (thread-store `archive_thread.rs` and
 * `unarchive_thread.rs` `acquire_writer_lock`, rollout `writer_lock.rs` `WouldBlock`), so a session
 * open in another Codex is refused by Codex itself, and the answer comes only once the store
 * changed (thread_processor `thread_archive`, `thread_unarchive`). The conversation's own session is
 * never archived.
 *
 * Not served (GAP-CONNECTOR):
 * - `mcp`, `tasks`, `hooks`: they need the loaded thread, which the second app-server answers
 *   "thread not found" for (`load_thread` = `thread_manager.get_thread`, mcp_processor.rs;
 *   `thread_background_terminals_list_inner`, thread_processor.rs; `hooks_list_response`,
 *   catalog_processor.rs).
 * - `session-rename` of the conversation's own session: from a process that has not loaded it, Codex
 *   writes the name to its store without the thread's writer lock (thread_manager
 *   `update_thread_metadata` takes the store path; thread-store `update_thread_metadata.rs` takes the
 *   writer lock only for a memory-mode or git patch), beside the person's own Codex writing the same
 *   thread, and the second app-server cannot see an in-flight turn. Not shown to be safe.
 * - `extensions`: `plugin/installed` starts Codex's remote installed-plugin bundle sync, which writes
 *   plugin files into the person's CODEX_HOME (core-plugins manager.rs
 *   `maybe_start_remote_installed_plugin_bundle_sync`, called from plugins.rs
 *   `plugin_installed_response`), and `skills/list` with `forceReload` clears the plugin cache. A read
 *   must change nothing, so the kind is not served.
 * - Writes into the person's own Codex config (skills, settings, MCP sign-in): never made.
 *
 * The second app-server and the person's CODEX_HOME (codex-cli 0.173.0; the controller is spawned
 * by native-queue.ts `CodexController.start`, unchanged on main): with no thread loaded it starts no
 * MCP server and runs no hook, because both belong to a loaded thread (`McpManager` only resolves
 * config; `mcpServerStatus/list` starts connections only for a thread, mcp_processor.rs; hooks run
 * in a session). At startup it opens Codex's SQLite state, migrating it and waiting for its rollout
 * backfill (state runtime.rs `init`, rollout state_db.rs `try_init`; app-server lib.rs moves a
 * damaged database aside), and it refreshes the model catalog every 4.5 min
 * (models_refresh_worker.rs). The controller starts it with plugins off (`LEAVE_PLUGINS`). With
 * plugins on, Codex's default, it would run the plugin startup tasks: curated plugin repo sync,
 * configured marketplace auto-upgrade, remote installed-plugin cache refresh (core-plugins
 * manager.rs `maybe_start_plugin_startup_tasks_for_config`). Such an upgrade removes the folder of
 * the version the person's own Codex has loaded (measured with 0.145.0, 0.173.0 and 0.180.0). The
 * native controls add no new start and no read that writes.
 */
import { createHmac, randomBytes } from "node:crypto";
import { NativeRefused, type NativeActRequest, type NativeDispatcher, type NativeReadPage, type NativeReadQuery } from "@cotal-ai/connector-core";
import type { NativeActionName, NativeKind, NativeRow, NativeSessionRow, NativeSettingRow } from "@cotal-ai/core";
import { codexNative, type NativeHost } from "./native.js";
import { historyRow, sessionRow, type CodexHistoryItem } from "./native-rows.js";

/** The store-backed reads the second app-server answers for a thread it has not loaded. */
export const CONNECTED_READS: ReadonlySet<string> = new Set([
  "thread/read", "thread/list", "thread/items/list", "account/read", "account/rateLimits/read", "config/read",
]);
/** The store-backed writes it may send, never for the conversation's own thread. */
export const CONNECTED_WRITES: ReadonlySet<string> = new Set(["thread/archive", "thread/unarchive"]);
/** The kinds served for a connected conversation. */
export const CONNECTED_KINDS: ReadonlySet<NativeKind> = new Set(["sessions", "history", "accounts", "limits", "settings"]);
export const CONNECTED_ACTIONS: ReadonlySet<NativeActionName> = new Set(["session-archive", "session-unarchive"]);

/** What the dispatcher needs: one request to the second app-server. An error answer throws. */
export interface ConnectedCodex {
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
}

/** Codex's error answer, as the controller reports it. */
export type IsRefusal = (error: unknown) => boolean;

/** The native dispatcher for the connected conversation `thread`, whose directory is `cwd`. */
export function connectedCodexNative(codex: ConnectedCodex, thread: string, cwd: string, isRefusal: IsRefusal): NativeDispatcher {
  const host: NativeHost = {
    thread,
    cwd,
    supportsCheckpoints: false,
    supportsSubagentTasks: false,
    // The second app-server sees no turn of the person's process; nothing here needs an idle thread.
    busy: true,
    nativeRequest(method, params) {
      if (!CONNECTED_READS.has(method)) return Promise.reject(new Error(`${method} is not served for a connected conversation`));
      if (method === "account/read" && params.refreshToken !== false) return Promise.reject(new Error("account/read is sent without a token refresh"));
      return codex.request(method, params);
    },
    nameThread: () => Promise.reject(new Error("a connected conversation is not renamed from Cotal")),
    // The shared dispatcher's writes (skills, settings, MCP sign-in, terminal stops) never run here:
    // they would change the person's own Codex config or need the loaded thread. Archive and
    // unarchive go through `codex.request` below, under CONNECTED_WRITES.
    nativeWrite: (method) => Promise.reject(new Error(`${method} is not served for a connected conversation`)),
    // The person's MCP sign-ins are theirs; this conversation starts none.
    mcpSignIn: false,
    // The second app-server reports no change of the person's thread; every read is fresh.
    on: () => undefined,
  };
  const inner = codexNative(() => host);
  const sessions = connectedSessions(host, thread);

  return {
    kinds: CONNECTED_KINDS,
    actions: CONNECTED_ACTIONS,
    async read(q) {
      if (q.kind === "sessions") return sessions.read(q);
      // History names a session by the row id the sessions read issued.
      if (q.kind === "history") return sessions.history(q);
      const page = await inner.read(q);
      // Nothing here writes the person's own config: a setting is shown, never editable.
      return { ...page, items: page.items.map((row): NativeRow => (isSettingRow(row) ? readOnlySetting(row) : { ...row, actions: [] })) };
    },
    async act(req: NativeActRequest) {
      const row = sessions.row(req.resourceId);
      if (!row) throw new NativeRefused("the session is not one this conversation listed", "not-found");
      if (row.nativeId === thread) throw new NativeRefused("this conversation's own session is not archived", "failed-precondition");
      const archive = req.action === "session-archive";
      if (row.archived === archive) throw new NativeRefused(archive ? "the session is already archived" : "the session is not archived", "failed-precondition");
      if (archive && row.active) throw new NativeRefused("Codex reports the session running", "failed-precondition");
      try {
        await codex.request(archive ? "thread/archive" : "thread/unarchive", { threadId: row.nativeId });
      } catch (e) {
        if (isRefusal(e)) throw new NativeRefused(archive ? "Codex refused to archive the session" : "Codex refused to unarchive the session", "failed-precondition");
        throw e;
      }
      return { status: "applied" };
    },
  };
}

/** A settings row: the only row kind with a `setting` and an `editable` field. */
function isSettingRow(row: NativeRow): row is NativeSettingRow {
  return "setting" in row && "editable" in row;
}

/** A setting as a connected conversation shows it: its value, never editable, with no choices. */
function readOnlySetting(row: NativeSettingRow): NativeSettingRow {
  const base = { id: row.id, title: row.title, scope: row.scope, setting: row.setting, actions: [], editable: false, ...(row.description !== undefined ? { description: row.description } : {}) };
  return typeof row.value === "boolean" ? { ...base, value: row.value } : { ...base, value: row.value };
}

/** The connected conversation's sessions: its own first, then the saved and then the archived
 *  sessions of its directory, newest first, paged with Codex's own cursor (as native.ts lists them
 *  for a Manager-started agent), and the history of a listed one. Resource ids are HMACs of the
 *  native id under a key this process draws. */
function connectedSessions(host: NativeHost, current: string) {
  const key = randomBytes(32);
  const idOf = (kind: string, native: string): string => createHmac("sha256", key).update(`${kind}\u0000${native}`).digest("base64url").slice(0, 32);
  const rows = new Map<string, { nativeId: string; archived: boolean; active: boolean }>();
  const ask = (method: string, params: Record<string, unknown>) => host.nativeRequest(method, params);

  async function read(q: NativeReadQuery): Promise<NativeReadPage> {
    let phase = q.position === undefined ? "a" : q.position[0];
    let cursor = q.position === undefined ? undefined : q.position.slice(1) || undefined;
    if (phase !== "a" && phase !== "b") throw new Error("the page position is not one this connector issued");
    const items: NativeSessionRow[] = [];
    // The lookup changes only once the lane admits this page; until then the page's own rows are held here.
    const seen = new Map<string, { nativeId: string; archived: boolean; active: boolean }>();
    const add = (t: unknown, archived: boolean, own = false): void => {
      const nativeId = (t as { id?: unknown } | null)?.id;
      if (typeof nativeId !== "string" || (!own && nativeId === current)) return;
      const id = idOf("sessions", nativeId);
      const listed = (p: string): boolean => rows.has(p) || seen.has(p);
      const row = sessionRow({ thread: t, archived, current: own }, id, (parent) => (listed(idOf("sessions", parent)) ? idOf("sessions", parent) : undefined));
      if (!row) return;
      seen.set(id, { nativeId, archived, active: row.state === "active" });
      row.actions = own ? [] : archived ? [{ action: "session-unarchive", availability: "enabled" }]
        : row.state === "active" ? [{ action: "session-archive", availability: "locked", reason: "Codex reports this session running" }]
        : [{ action: "session-archive", availability: "enabled" }];
      items.push(row);
    };
    if (q.position === undefined) {
      const own = (await ask("thread/read", { threadId: current })) as { thread?: unknown } | undefined;
      if (!own?.thread) throw new Error("thread/read answered with no thread");
      add(own.thread, false, true);
    }
    let ended = false;
    while (items.length < q.limit && !ended) {
      const page = (await ask("thread/list", { cwd: [host.cwd], sortKey: "updated_at", limit: q.limit - items.length, ...(phase === "b" ? { archived: true } : {}), ...(cursor ? { cursor } : {}) })) as { data?: unknown; nextCursor?: unknown } | undefined;
      if (!Array.isArray(page?.data)) throw new Error("thread/list answered with no data list");
      for (const t of page.data) add(t, phase === "b");
      cursor = typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : undefined;
      if (cursor) continue;
      if (phase === "b") ended = true;
      else phase = "b";
    }
    // Another Codex can change these sessions without telling this process: bind pages to the rows.
    const commit = (): void => { for (const [id, r] of seen) rows.set(id, r); };
    return { snapshot: idOf("sessions-snapshot", JSON.stringify(items)), items, ...(ended ? {} : { next: `${phase}${cursor ?? ""}` }), commit };
  }

  async function history(q: NativeReadQuery): Promise<NativeReadPage> {
    const nativeId = q.resourceId === undefined ? undefined : rows.get(q.resourceId)?.nativeId;
    if (!nativeId) throw new Error("the session is not one this conversation listed");
    const page = (await ask("thread/items/list", { threadId: nativeId, sortDirection: "desc", limit: q.limit, ...(q.position !== undefined ? { cursor: q.position } : {}) })) as { data?: unknown; nextCursor?: unknown } | undefined;
    if (!Array.isArray(page?.data)) throw new Error("thread/items/list answered with no data list");
    const items = (page.data as CodexHistoryItem[]).flatMap((entry) => {
      const row = historyRow(entry, (itemId) => idOf("history", `${nativeId}\u0000${itemId}`));
      return row ? [row] : [];
    });
    const next = typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : undefined;
    return { snapshot: `history:${q.resourceId}`, items, ...(next ? { next } : {}) };
  }

  return { read, history, row: (id: string) => rows.get(id) };
}
