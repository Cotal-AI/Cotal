/**
 * The Codex agent's native controls on its `agent` endpoint (SPEC 13.22, revision 11): what the
 * seat's own `codex app-server` reports, read through the client the host already drives, on the
 * seat's private CODEX_HOME. Every read is one of the driver's allowed read methods to that one
 * child (see `AppServerDriver.nativeRequest`); nothing starts a second app-server and nothing reads
 * Codex's files directly.
 *
 * | kind | native read (codex-cli 0.172.0) |
 * | --- | --- |
 * | `mcp` | `mcpServerStatus/list` for the seat's thread, with `config/read` for transport and scope |
 * | `extensions` | `plugin/installed` and `skills/list` for the seat's working directory |
 * | `sessions` | the seat's own thread (`thread/read`), then `thread/list` for its working directory, saved then archived |
 * | `history` | `thread/items/list` of one listed session, newest first |
 * | `tasks` | `thread/backgroundTerminals/list` and `thread/goal/get` of the seat's thread |
 * | `accounts` | `account/read` without a token refresh |
 * | `limits` | `account/rateLimits/read` |
 * | `hooks` | `hooks/list` of the seat's thread |
 *
 * `checkpoints`, `rules` and `settings` are not served: Codex lists no checkpoints (its
 * `thread/revert` rewinds a thread's history and restores no files), the app-server has no typed
 * permission rule listing, and the seat's own settings are its `options` (revision 10).
 *
 * The seat carries out no native action: every row offers none. Resource ids are HMACs of the
 * native id under a key this process draws, so a session keeps its id across reads and nothing
 * outside this process can turn one back into a Codex thread id.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { NativeDispatcher, NativeReadPage, NativeReadQuery } from "@cotal-ai/connector-core";
import type { NativeKind, NativeSessionRow } from "@cotal-ai/core";
import { accountRows, extensionRows, historyRow, hookRows, limitRows, mcpRows, sessionRow, taskRows, type CodexHistoryItem } from "./native-rows.js";

/** The kinds the Codex seat reads. */
export const CODEX_NATIVE_KINDS: ReadonlySet<NativeKind> = new Set(["mcp", "extensions", "sessions", "history", "tasks", "accounts", "limits", "hooks"]);

/** What the native reads need from the seat's app-server client. */
export interface NativeHost {
  /** The seat's current thread, once it started. */
  readonly thread: string | undefined;
  /** The seat's working directory, the thread's cwd. */
  readonly cwd: string;
  /** One read request to the seat's own app-server. An error answer throws. */
  nativeRequest(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** Every notification Codex sends, by method, with its params. */
  on(event: "native", listener: (method: string, params?: Record<string, unknown>) => void): unknown;
}

/** The notifications after which an earlier native view may be stale. A turn's end moves the
 *  sessions' activity and their history; the rest name what they changed. */
export const CODEX_NATIVE_CHANGES: ReadonlySet<string> = new Set([
  "thread/started", "thread/archived", "thread/unarchived", "thread/deleted", "thread/closed", "thread/name/updated",
  "thread/goal/updated", "thread/goal/cleared", "turn/completed",
  "mcpServer/startupStatus/updated", "mcpServer/oauthLogin/completed", "skills/changed",
  "account/updated", "account/login/completed", "account/rateLimits/updated",
]);

/** A seat's native dispatcher. `host` is read at each call, because the driver is built after the
 *  agent that owns the dispatcher. */
export function codexNative(host: () => NativeHost): NativeDispatcher {
  const key = randomBytes(32);
  const idOf = (kind: string, native: string): string => createHmac("sha256", key).update(`${kind}\u0000${native}`).digest("base64url").slice(0, 32);
  /** The native thread behind each session row id this process issued. */
  const threads = new Map<string, string>();
  let generation = 0;
  const snapshot = (kind: string): string => `${kind}:${generation}`;
  const thread = (): string => {
    const t = host().thread;
    if (!t) throw new Error("the Codex thread has not started");
    return t;
  };
  const ask = (method: string, params: Record<string, unknown>): Promise<unknown> => host().nativeRequest(method, params);

  const readers: Record<string, (q: NativeReadQuery) => Promise<NativeReadPage>> = {
    async mcp(q) {
      const [status, config] = await Promise.all([
        ask("mcpServerStatus/list", { threadId: thread(), detail: "toolsAndAuthOnly", limit: 100 }),
        ask("config/read", { includeLayers: false, cwd: host().cwd }),
      ]);
      return pageOf(mcpRows(status, config, (name) => idOf("mcp", name)), q, snapshot("mcp"));
    },
    async extensions(q) {
      const [plugins, skills] = await Promise.all([ask("plugin/installed", { cwds: [host().cwd] }), ask("skills/list", { cwds: [host().cwd] })]);
      return pageOf(extensionRows(plugins, skills, (k, n) => idOf(`extensions:${k}`, n)), q, snapshot("extensions"));
    },
    sessions: (q) => readSessions(q),
    async history(q) {
      const nativeId = q.resourceId === undefined ? undefined : threads.get(q.resourceId);
      if (!nativeId) throw new Error("the session is not one this seat listed");
      const page = (await ask("thread/items/list", { threadId: nativeId, sortDirection: "desc", limit: q.limit, ...(q.position !== undefined ? { cursor: q.position } : {}) })) as { data?: unknown; nextCursor?: unknown } | undefined;
      if (!Array.isArray(page?.data)) throw new Error("thread/items/list answered with no data list");
      const items = (page.data as CodexHistoryItem[]).flatMap((entry) => {
        const row = historyRow(entry, (itemId) => idOf("history", `${nativeId}\u0000${itemId}`));
        return row ? [row] : [];
      });
      const next = typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : undefined;
      return { snapshot: `${snapshot("history")}:${q.resourceId}`, items, ...(next ? { next } : {}) };
    },
    async tasks(q) {
      const t = thread();
      const [terminals, goal] = await Promise.all([ask("thread/backgroundTerminals/list", { threadId: t, limit: 100 }), ask("thread/goal/get", { threadId: t })]);
      return pageOf(taskRows(terminals, goal, (k, n) => idOf(`tasks:${k}`, n)), q, snapshot("tasks"));
    },
    async accounts() {
      return { snapshot: snapshot("accounts"), items: accountRows(await ask("account/read", { refreshToken: false }), idOf("accounts", "codex")) };
    },
    async limits(q) {
      return pageOf(limitRows(await ask("account/rateLimits/read", { excludeResetCreditDetails: true }), (n) => idOf("limits", n)), q, snapshot("limits"));
    },
    async hooks(q) {
      return pageOf(hookRows(await ask("hooks/list", { threadId: thread() }), (n) => idOf("hooks", n)), q, snapshot("hooks"));
    },
  };

  /** The seat's own thread first, then the saved threads of its working directory and then the
   *  archived ones, each newest first, paged with Codex's own cursor. A position is the list it is
   *  in (`a` saved, `b` archived) and Codex's cursor in it. */
  async function readSessions(q: NativeReadQuery): Promise<NativeReadPage> {
    const current = thread();
    let phase = q.position === undefined ? "a" : q.position[0];
    let cursor = q.position === undefined ? undefined : q.position.slice(1) || undefined;
    if (phase !== "a" && phase !== "b") throw new Error("the page position is not one this connector issued");
    const items: NativeSessionRow[] = [];
    const add = (t: unknown, archived: boolean, own = false): void => {
      const nativeId = (t as { id?: unknown } | null)?.id;
      if (typeof nativeId !== "string" || (!own && nativeId === current)) return;
      const id = idOf("sessions", nativeId);
      threads.set(id, nativeId);
      const row = sessionRow({ thread: t, archived, current: own }, id, (parent) => (threads.has(idOf("sessions", parent)) ? idOf("sessions", parent) : undefined));
      if (row) items.push(row);
    };
    if (q.position === undefined) {
      const own = (await ask("thread/read", { threadId: current })) as { thread?: unknown } | undefined;
      if (!own?.thread) throw new Error("thread/read answered with no thread");
      add(own.thread, false, true);
    }
    // Fill the page. The end of the archived list ends the view, so no cursor follows it.
    let ended = false;
    while (items.length < q.limit && !ended) {
      const page = (await ask("thread/list", { cwd: [host().cwd], sortKey: "updated_at", limit: q.limit - items.length, ...(phase === "b" ? { archived: true } : {}), ...(cursor ? { cursor } : {}) })) as { data?: unknown; nextCursor?: unknown } | undefined;
      if (!Array.isArray(page?.data)) throw new Error("thread/list answered with no data list");
      for (const t of page.data) add(t, phase === "b");
      cursor = typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : undefined;
      if (cursor) continue;
      if (phase === "b") ended = true;
      else phase = "b";
    }
    return { snapshot: snapshot("sessions"), items, ...(ended ? {} : { next: `${phase}${cursor ?? ""}` }) };
  }

  return {
    kinds: CODEX_NATIVE_KINDS,
    async read(q) {
      const reader = readers[q.kind];
      if (!reader) throw new Error(`Codex serves no ${q.kind}`);
      return reader(q);
    },
    watchNative(changed) {
      host().on("native", (method, params) => {
        if (!CODEX_NATIVE_CHANGES.has(method)) return;
        // A deleted thread is gone from Codex's store, and its row id is forgotten with it.
        if (method === "thread/deleted" && typeof params?.threadId === "string") threads.delete(idOf("sessions", params.threadId));
        generation++;
        changed();
      });
    },
  };
}

/** One page of a list read whole: the position is an offset this module issued. */
function pageOf<T>(all: readonly T[], q: NativeReadQuery, snap: string): { snapshot: string; items: T[]; next?: string } {
  const from = q.position === undefined ? 0 : Number(q.position);
  if (!Number.isSafeInteger(from) || from < 0) throw new Error("the page position is not one this connector issued");
  const items = all.slice(from, from + q.limit);
  const end = from + items.length;
  return { snapshot: snap, items, ...(end < all.length ? { next: String(end) } : {}) };
}
