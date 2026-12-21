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
 * | `checkpoints` | `thread/turns/list` of the seat's own idle thread, completed user turns only |
 * | `tasks` | `thread/backgroundTerminals/list` and `thread/goal/get` of the seat's thread |
 * | `accounts` | `account/read` without a token refresh |
 * | `limits` | `account/rateLimits/read` |
 * | `hooks` | `hooks/list` of the seat's thread |
 * | `settings` | selected scalars and layer scopes from `config/read` for the seat's working directory |
 *
 * `checkpoints` offers read-only conversation points on the qualified build. The app-server has
 * no typed permission rule listing. Thread options remain on `options` (revision 10).
 *
 * `session-rename` of the seat's own thread is offered only on its `current` row: `thread/name/set`,
 * then `thread/read` to see the name Codex keeps. It is refused while a turn runs, for a title that
 * starts with `/` or names a URL, and for any other session. `session-archive` is offered on every
 * other saved row and `session-unarchive` on every archived one: `thread/archive` and
 * `thread/unarchive`, as Codex's own `/archive` and its archived list do. Codex archives a thread's
 * spawned workers with it and shuts a loaded thread down first, so a row Codex reports running is
 * offered archive locked, and the seat's own thread is never archived. Codex answers each only once
 * its store changed, so an answer is `applied` and an error answer is refused; a lost answer is
 * `unknown` until Codex reports `thread/archived` or `thread/unarchived` for that thread.
 * `mcp-sign-in` is offered on an HTTP MCP server Codex reports not signed in (see native-mcp.ts).
 * A skill row offers `extension-enable` or `extension-disable` (see native-skills.ts), and a setting
 * from the seat's own Codex config `setting-set` (see native-settings.ts), and a background terminal
 * `task-stop` (see native-tasks.ts). Resource ids are HMACs of the
 * native id under a key this process draws, so a session keeps its id across reads and nothing
 * outside this process can turn one back into a Codex thread id.
 */
import { createHmac, randomBytes } from "node:crypto";
import { NativeRefused, type NativeActRequest, type NativeActResult, type NativeDispatcher, type NativeReadPage, type NativeReadQuery, type NativeSettlement } from "@cotal-ai/connector-core";
import type { NativeActionName, NativeKind, NativeSessionRow } from "@cotal-ai/core";
import { AppServerRpcError } from "./app-server.js";
import { checkpointPage } from "./checkpoints.js";
import { mcpSignIn } from "./native-mcp.js";
import { settingWrites } from "./native-settings.js";
import { skillSwitch } from "./native-skills.js";
import { taskStop } from "./native-tasks.js";
import { activeSubagentRows } from "./native-subagents.js";
import { accountRows, extensionInventory, historyRow, hookRows, limitRows, mcpRows, sessionRow, settingRows, taskRows, type CodexHistoryItem } from "./native-rows.js";

/** The kinds the Codex seat reads. */
export const CODEX_NATIVE_KINDS: ReadonlySet<NativeKind> = new Set(["mcp", "extensions", "sessions", "history", "tasks", "accounts", "limits", "hooks", "settings"]);
const WITH_CHECKPOINTS: ReadonlySet<NativeKind> = new Set([...CODEX_NATIVE_KINDS, "checkpoints"]);
const MAX_MCP_SERVERS = 256;
/** The actions the Codex seat carries out. */
export const CODEX_NATIVE_ACTIONS: ReadonlySet<NativeActionName> =
  new Set(["session-rename", "session-archive", "session-unarchive", "mcp-sign-in", "extension-enable", "extension-disable", "setting-set", "task-stop"]);

/** The native writes, as `AppServerDriver.nativeWrite` sends them. */
export type NativeWriteMethod = "thread/archive" | "thread/unarchive" | "mcpServer/oauth/login" | "skills/config/write" | "config/batchWrite" | "thread/backgroundTerminals/terminate";
export interface NativeWriteParams { threadId?: string; name?: string; timeoutSecs?: number; path?: string; enabled?: boolean; key?: string; value?: string | boolean; processId?: string }

/** What the native reads need from the seat's app-server client. */
export interface NativeHost {
  /** The seat's current thread, once it started. */
  readonly thread: string | undefined;
  /** Whether this app-server build has the qualified turn summary view. */
  readonly supportsCheckpoints?: boolean;
  /** The seat keeps MCP sign-ins in its own home for this lifecycle only (mcp-credentials.ts). */
  readonly mcpSignIn?: boolean;
  /** A Codex TUI is attached to the seat's thread (host-tui.ts), so its `[tui]` settings are shown. */
  readonly tuiAttached?: boolean;
  /** Whether this app-server build has the qualified direct-worker inventory. */
  readonly supportsSubagentTasks?: boolean;
  /** The seat's working directory, the thread's cwd. */
  readonly cwd: string;
  /** One read request to the seat's own app-server. An error answer throws. */
  nativeRequest(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** Name the seat's own thread. An error answer throws `AppServerRpcError`, and Codex changed nothing. */
  nameThread(threadId: string, name: string): Promise<void>;
  /** Archive or unarchive another saved thread, start a sign-in to one MCP server of the seat's
   *  thread, or turn one listed skill on or off in the seat's own Codex config. An error answer
   *  throws `AppServerRpcError`, and Codex changed nothing. */
  nativeWrite(method: NativeWriteMethod, params: NativeWriteParams): Promise<unknown>;
  /** A turn runs on the thread, the host's or one typed into the attached TUI. */
  readonly busy: boolean;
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
  /** Whether each listed session row was archived when it was last listed. */
  const archivedRows = new Map<string, boolean>();
  const signIn = mcpSignIn(host);
  const switches = skillSwitch(host);
  const settings = settingWrites(host, (n) => idOf("settings", n));
  const stops = taskStop(host);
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
      const [answer, config] = await Promise.all([
        ask("mcpServerStatus/list", { threadId: thread(), detail: "toolsAndAuthOnly", limit: MAX_MCP_SERVERS }),
        ask("config/read", { includeLayers: false, cwd: host().cwd }),
      ]);
      const status = answer as { data?: unknown; nextCursor?: unknown } | undefined;
      if (!Array.isArray(status?.data) || status.data.length > MAX_MCP_SERVERS || status.nextCursor !== null) {
        throw new Error("Codex did not return a complete bounded MCP inventory");
      }
      const rows = mcpRows(status, config, (name) => idOf("mcp", name));
      const commit = signIn.listed(status.data, rows, (name) => idOf("mcp", name));
      // A local config edit can change the projected rows without a native notification.
      return { ...pageOf(rows, q, idOf(snapshot("mcp"), JSON.stringify(rows))), commit };
    },
    async extensions(q) {
      const cwds = [host().cwd];
      const [plugins, skills] = await Promise.all([
        ask("plugin/installed", { cwds }),
        // In-place skill edits may not notify. Reload discovery on the first page, not every continuation.
        ask("skills/list", { cwds, ...(q.position === undefined ? { forceReload: true } : {}) }),
      ]);
      const { rows, skills: listed } = extensionInventory(plugins, skills, (k, n) => idOf(`extensions:${k}`, n));
      const commit = switches.listed(rows, listed);
      // A reload can change the inventory without a skills/changed notification.
      return { ...pageOf(rows, q, idOf(snapshot("extensions"), JSON.stringify(rows))), commit };
    },
    sessions: (q) => readSessions(host(), q, { threads, archivedRows, idOf, snapshot: snapshot("sessions") }),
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
    checkpoints(q) {
      const t = thread();
      const sessionId = idOf("sessions", t);
      return checkpointPage(host(), t, q, `${snapshot("checkpoints")}:${sessionId}`, sessionId, (turn) => idOf("checkpoints", `${t}\u0000${turn}`));
    },
    async tasks(q) {
      const live = host(), t = thread();
      const [terminals, goal, subagents] = await Promise.all([
        live.nativeRequest("thread/backgroundTerminals/list", { threadId: t, limit: 100 }),
        readTaskGoal(live, t),
        activeSubagentRows(live, t, id => idOf("tasks:agent", id)),
      ]);
      if (host() !== live || live.thread !== t) throw new Error("the Codex thread changed during the tasks read");
      const rows = [...taskRows(terminals, goal, (k, n) => idOf(`tasks:${k}`, n)), ...subagents];
      const commit = stops.listed(t, terminals, rows, (n) => idOf("tasks:terminal", n));
      // A background process or worker can end without a native view notification. Bind pages to the rows.
      return { ...pageOf(rows, q, idOf(snapshot("tasks"), JSON.stringify([t, rows]))), commit };
    },
    async accounts() {
      return { snapshot: snapshot("accounts"), items: accountRows(await ask("account/read", { refreshToken: false }), idOf("accounts", "codex")) };
    },
    limits: (q) => readRateLimits(q, ask, idOf, snapshot),
    async hooks(q) {
      return pageOf(hookRows(await ask("hooks/list", { threadId: thread() }), (n) => idOf("hooks", n)), q, snapshot("hooks"));
    },
    async settings(q) {
      const rows = settingRows(await ask("config/read", { includeLayers: false, cwd: host().cwd }), (n) => idOf("settings", n), host().tuiAttached === true);
      return pageOf(rows, q, idOf(snapshot("settings"), JSON.stringify(rows)));
    },
  };

  const acts = nativeActions(host, threads, archivedRows, { signIn, switches, settings, stops });
  return {
    get kinds() { return host().supportsCheckpoints ? WITH_CHECKPOINTS : CODEX_NATIVE_KINDS; },
    actions: CODEX_NATIVE_ACTIONS,
    async read(q) {
      const reader = readers[q.kind];
      if (!reader) throw new Error(`Codex serves no ${q.kind}`);
      return reader(q);
    },
    act: acts.act,
    watchNative(changed) {
      host().on("native", (method, params) => {
        acts.observe(method, params);
        const currentThread = typeof params?.threadId === "string" && params.threadId === host().thread;
        if ((method === "thread/goal/updated" || method === "thread/goal/cleared") && !currentThread) return;
        const checkpointChange = (method === "thread/reverted" || method === "turn/started") && currentThread && host().supportsCheckpoints;
        if (!CODEX_NATIVE_CHANGES.has(method) && !checkpointChange) return;
        // A deleted thread is gone from Codex's store, and its row id is forgotten with it.
        if (method === "thread/deleted" && typeof params?.threadId === "string") threads.delete(idOf("sessions", params.threadId));
        generation++;
        changed();
      });
    },
  };
}

/** The native actions, and the notifications that settle one whose answer was lost or came later. */
function nativeActions(host: () => NativeHost, threads: ReadonlyMap<string, string>, archivedRows: ReadonlyMap<string, boolean>, more: {
  signIn: ReturnType<typeof mcpSignIn>; switches: ReturnType<typeof skillSwitch>; settings: ReturnType<typeof settingWrites>; stops: ReturnType<typeof taskStop>;
}) {
  const { signIn, switches, settings, stops } = more;
  const naming = sessionNaming(host, threads);
  const archiving = sessionArchiving(host, threads, archivedRows);
  return {
    async act(req: NativeActRequest, settle: (o: NativeSettlement) => void): Promise<NativeActResult> {
      if (req.action === "session-rename") return naming.rename(req, settle);
      if (req.action === "session-archive" || req.action === "session-unarchive") return archiving.act(req, settle);
      if (req.action === "mcp-sign-in") return signIn.act(req, settle);
      if (req.action === "extension-enable" || req.action === "extension-disable") return switches.act(req, settle);
      if (req.action === "setting-set") return settings.act(req, settle);
      if (req.action === "task-stop") return stops.act(req, settle);
      throw new NativeRefused(`Codex carries out no ${req.action}`, "unimplemented");
    },
    observe(method: string, params?: Record<string, unknown>): void {
      if (method === "thread/name/updated") naming.observe(params);
      if (method === "thread/archived" || method === "thread/unarchived") archiving.observe(method, params);
      signIn.observe(method, params);
      stops.observe(method, params);
    },
  };
}

function sessionNaming(host: () => NativeHost, threads: ReadonlyMap<string, string>) {
  /** `session-rename` of the seat's own thread. The row was offered by the latest view; the thread
   *  it names is checked again here, against the thread the seat runs now. A rename whose answer was
   *  lost, or that Codex answered but does not read back, is `unknown`; it settles `applied` once
   *  Codex reports or reads back the new name on that thread, and stays unknown otherwise. */
  async function rename(req: NativeActRequest, settle: (o: NativeSettlement) => void): Promise<{ status: "applied" }> {
    const nativeId = threads.get(req.resourceId);
    const current = host().thread;
    if (!nativeId || !current || nativeId !== current) throw new NativeRefused("only the seat's own session is renamed", "failed-precondition");
    const title = typeof req.args.title === "string" ? req.args.title.trim() : "";
    if (!title || title.startsWith("/") || /[a-z][a-z0-9+.-]*:\/\//i.test(title)) throw new NativeRefused("a session title is plain words, not a command or a URL", "bad-request");
    if (host().busy) throw new NativeRefused("a turn is running on the session", "failed-precondition");
    // A name the thread already has would read back as applied whether or not this rename landed.
    if (await readsName(current, title)) throw new NativeRefused("the session already has this title", "failed-precondition");
    try {
      await host().nameThread(current, title);
    } catch (e) {
      // An error answer is Codex refusing the name, so nothing changed. Anything else may have landed.
      if (e instanceof AppServerRpcError) throw new NativeRefused("Codex refused the name", "failed-precondition");
      watchRename(current, title, settle);
      throw e;
    }
    if (await readsName(current, title)) return { status: "applied" };
    watchRename(current, title, settle);
    throw new Error("Codex answered the rename but reads another name");
  }

  /** Does Codex read `title` as the name of `threadId`? A failed read is no evidence either way. */
  async function readsName(threadId: string, title: string): Promise<boolean> {
    const read = (await host().nativeRequest("thread/read", { threadId }).catch(() => undefined)) as { thread?: { name?: unknown } } | undefined;
    return read?.thread?.name === title;
  }

  /** Settle an unknown rename `applied` when Codex reports the new name on that thread, or when a
   *  later read shows it. Nothing here ever settles it refused: a name that never shows proves nothing. */
  function watchRename(threadId: string, title: string, settle: (o: NativeSettlement) => void): void {
    let done = false;
    const applied = (): void => {
      if (done) return;
      done = true;
      renames.delete(watch);
      settle({ status: "applied" });
    };
    const watch = { threadId, title, applied };
    renames.add(watch);
    void readsName(threadId, title).then((yes) => { if (yes) applied(); });
  }
  /** Unknown renames waiting for Codex to report their name. */
  const renames = new Set<{ threadId: string; title: string; applied: () => void }>();

  return {
    rename,
    observe(params?: Record<string, unknown>) {
      for (const w of [...renames]) if (params?.threadId === w.threadId && params.threadName === w.title) w.applied();
    },
  };
}

/** What the session reads keep across calls: the native thread behind each row id this process
 *  issued, and the list each row was in when last read. */
interface SessionBook {
  readonly threads: Map<string, string>;
  readonly archivedRows: Map<string, boolean>;
  idOf(kind: string, native: string): string;
  readonly snapshot: string;
}

/** The seat's own thread first, then the saved threads of its working directory and then the
 *  archived ones, each newest first, paged with Codex's own cursor. A position is the list it is
 *  in (`a` saved, `b` archived) and Codex's cursor in it. */
async function readSessions(live: NativeHost, q: NativeReadQuery, s: SessionBook): Promise<NativeReadPage> {
  const current = live.thread;
  if (!current) throw new Error("the Codex thread has not started");
  const { threads, archivedRows, idOf } = s;
  // The lookups change only once the lane admits this page; until then the page's own rows are held here.
  const seen = new Map<string, { nativeId: string; archived: boolean }>();
  let phase = q.position === undefined ? "a" : q.position[0];
  let cursor = q.position === undefined ? undefined : q.position.slice(1) || undefined;
  if (phase !== "a" && phase !== "b") throw new Error("the page position is not one this connector issued");
  const items: NativeSessionRow[] = [];
  const add = (t: unknown, archived: boolean, own = false): void => {
    const nativeId = (t as { id?: unknown } | null)?.id;
    if (typeof nativeId !== "string" || (!own && nativeId === current)) return;
    const id = idOf("sessions", nativeId);
    seen.set(id, { nativeId, archived });
    const listed = (p: string): boolean => threads.has(p) || seen.has(p);
    const row = sessionRow({ thread: t, archived, current: own }, id, (parent) => (listed(idOf("sessions", parent)) ? idOf("sessions", parent) : undefined));
    if (!row) return;
    row.actions = sessionOffers(row, own);
    items.push(row);
  };
  if (q.position === undefined) {
    const own = (await live.nativeRequest("thread/read", { threadId: current })) as { thread?: unknown } | undefined;
    if (!own?.thread) throw new Error("thread/read answered with no thread");
    add(own.thread, false, true);
  }
  // Fill the page. The end of the archived list ends the view, so no cursor follows it.
  let ended = false;
  while (items.length < q.limit && !ended) {
    const page = (await live.nativeRequest("thread/list", { cwd: [live.cwd], sortKey: "updated_at", limit: q.limit - items.length, ...(phase === "b" ? { archived: true } : {}), ...(cursor ? { cursor } : {}) })) as { data?: unknown; nextCursor?: unknown } | undefined;
    if (!Array.isArray(page?.data)) throw new Error("thread/list answered with no data list");
    for (const t of page.data) add(t, phase === "b");
    cursor = typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : undefined;
    if (cursor) continue;
    if (phase === "b") ended = true;
    else phase = "b";
  }
  const commit = (): void => {
    for (const [id, r] of seen) { threads.set(id, r.nativeId); archivedRows.set(id, r.archived); }
  };
  return { snapshot: s.snapshot, items, ...(ended ? {} : { next: `${phase}${cursor ?? ""}` }), commit };
}

/** What a session row offers: a rename of the seat's own, an unarchive of an archived one, and an
 *  archive of any other, locked while Codex reports it running. */
function sessionOffers(row: NativeSessionRow, own: boolean): NativeSessionRow["actions"] {
  if (own) return [{ action: "session-rename", availability: "enabled" }];
  if (row.state === "archived") return [{ action: "session-unarchive", availability: "enabled" }];
  if (row.state === "active") return [{ action: "session-archive", availability: "locked", reason: "Codex reports this session running; archiving it would shut it down" }];
  return [{ action: "session-archive", availability: "enabled" }];
}

function sessionArchiving(host: () => NativeHost, threads: ReadonlyMap<string, string>, archivedRows: ReadonlyMap<string, boolean>) {
  /** Archive or unarchive one listed saved session, never the seat's own. The row is checked again
   *  here: the thread it names, and the list it was in when last listed. */
  async function act(req: NativeActRequest, settle: (o: NativeSettlement) => void): Promise<{ status: "applied" }> {
    const archive = req.action === "session-archive";
    const nativeId = threads.get(req.resourceId);
    if (!nativeId) throw new NativeRefused("the session is not one this seat listed", "not-found");
    if (nativeId === host().thread) throw new NativeRefused("the seat's own session is not archived", "failed-precondition");
    if (archivedRows.get(req.resourceId) === archive) throw new NativeRefused(archive ? "the session is already archived" : "the session is not archived", "failed-precondition");
    const method = archive ? "thread/archive" : "thread/unarchive";
    try {
      await host().nativeWrite(method, { threadId: nativeId });
    } catch (e) {
      // An error answer is Codex refusing, so nothing changed. Anything else may have landed.
      if (e instanceof AppServerRpcError) throw new NativeRefused(archive ? "Codex refused to archive the session" : "Codex refused to unarchive the session", "failed-precondition");
      pending.add({ method: archive ? "thread/archived" : "thread/unarchived", threadId: nativeId, settle });
      throw e;
    }
    return { status: "applied" };
  }
  /** Writes whose answer was lost, settled `applied` when Codex reports the change on that thread. */
  const pending = new Set<{ method: string; threadId: string; settle: (o: NativeSettlement) => void }>();
  return {
    act,
    observe(method: string, params?: Record<string, unknown>) {
      for (const w of [...pending]) {
        if (w.method !== method || params?.threadId !== w.threadId) continue;
        pending.delete(w);
        w.settle({ status: "applied" });
      }
    },
  };
}

/** The pinned app-servers use this exact refusal when their Goals feature is off. */
async function readTaskGoal(host: NativeHost, threadId: string): Promise<unknown> {
  try {
    return await host.nativeRequest("thread/goal/get", { threadId });
  } catch (error) {
    if (error instanceof AppServerRpcError && error.code === -32600 && error.message === "goals feature is disabled") return undefined;
    throw error;
  }
}

async function readRateLimits(
  q: NativeReadQuery, ask: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  idOf: (kind: string, native: string) => string, snapshot: (kind: string) => string,
) {
  const rows = limitRows(await ask("account/rateLimits/read", { excludeResetCreditDetails: true }), (n) => idOf("limits", n));
  // An explicit quota read can change the visible windows without a native notification.
  return pageOf(rows, q, idOf(snapshot("limits"), JSON.stringify(rows)));
}

/** One page of a list read whole: the position is an offset this module issued. */
function pageOf<T>(all: readonly T[], q: NativeReadQuery, snap: string): { snapshot: string; items: T[]; next?: string } {
  const from = q.position === undefined ? 0 : Number(q.position);
  if (!Number.isSafeInteger(from) || from < 0) throw new Error("the page position is not one this connector issued");
  const items = all.slice(from, from + q.limit);
  const end = from + items.length;
  return { snapshot: snap, items, ...(end < all.length ? { next: String(end) } : {}) };
}
