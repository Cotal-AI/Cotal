/**
 * The Jcode seat's native controls (SPEC 13.22, revision 11): the saved sessions of the seat's own
 * private instance, the history, conversation points, Overnight status and settings of the running session,
 * the skills Jcode has loaded, and a rename of the seat's session. The seat uses its existing Harness API connection
 * and returns closed typed rows that carry no native id, path or working dir.
 *
 * What Jcode 0.99.0 lets one connection see bounds what is served. A connection reads and renames
 * only the session it is attached to, so history and rename exist for the seat's own session alone;
 * attaching another session would move the seat. `list_sessions`, `archive_session` and
 * `restore_session` reach every session of the instance, but archiving is not offered: an archived
 * session is one a restarting seat does not come back to. Skills, settings, and Overnight status
 * use `runtime_commands`. Settings and Overnight pass explicit `status` arguments.
 * Conversation points use the live history's explicit final-assistant markers. No live MCP read,
 * seat account, rate limit, rule or hook view is served.
 *
 * Jcode announces none of these changes to another connection. The connector reports the changes
 * its own session commands make (`rename`, `rewind`, `compact`); for any other change the owner
 * reads again when it opens a panel, after an action settles and on a refresh.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { join, sep } from "node:path";
import { HarnessError, type JcodeClient, type SessionInfo } from "@1jehuang/jcode-sdk";
import { AGENT_NATIVE_HISTORY_TEXT_MAX, type NativeActionName, type NativeKind, type NativeRow, type NativeRows } from "@cotal-ai/core";
import {
  NativeRefused,
  type NativeActRequest, type NativeActResult, type NativeDispatcher, type NativeReadPage, type NativeReadQuery, type NativeSettlement,
} from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";

type Client = Pick<JcodeClient, "listSessions" | "getHistory" | "renameSession" | "supports" | "request"> & { on?: JcodeClient["on"] };
type Host = Pick<HostTurnState, "sessionId" | "turnActive" | "driving" | "reconnecting" | "nativeWatch" | "historyPoints"> & { client?: Client };

/** A title is one line of at most 120 code points, as the row schema takes it. */
const TITLE_MAX = 120;
const DESCRIPTION_MAX = 240;
/** The part of a 192 KiB reply a page fills before it ends early and names a next page. */
const PAGE_BYTES = 160 * 1024;
const STATUS_SETTINGS = [["memory", "Memory"], ["autoreview", "Automatic review"], ["autojudge", "Automatic judging"]] as const;

type RuntimeRead = "skills" | "overnight" | (typeof STATUS_SETTINGS)[number][0];
type Attached = { client: Client; sessionId: string };

function idleAndCurrent(host: Host, { client, sessionId }: Attached): boolean {
  return host.client === client && host.sessionId === sessionId && !host.reconnecting && !host.turnActive && !host.driving;
}

async function runtimeRead(client: Client, sessionId: string, command: RuntimeRead): Promise<Record<string, unknown> | undefined> {
  if (!client.supports("runtime_commands")) throw new Error("this Jcode bridge runs no runtime commands");
  // SDK 1.1.0 predates the request variant. Every read other than skills sends an explicit
  // status argument. Nothing from the caller picks the command or args.
  const request = { req: "runtime_command", session_id: sessionId, command, ...(command === "skills" ? {} : { args: ["status"] }) };
  const reply = (await client.request(request as unknown as Parameters<JcodeClient["request"]>[0])) as unknown as Record<string, unknown>;
  if (reply.ev !== "runtime_command_result" || (command === "overnight" && (reply.session_id !== sessionId || reply.command !== command)))
    throw new Error("Jcode did not answer the runtime read");
  const data = reply.data;
  return data !== null && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : undefined;
}

async function settingsPage(query: NativeReadQuery, host: Host, attached: Attached, idOf: (...parts: string[]) => string): Promise<NativeReadPage> {
  const { client, sessionId } = attached;
  const rows: NativeRows["settings"][] = [];
  for (const [setting, title] of STATUS_SETTINGS) {
    if (!idleAndCurrent(host, attached)) throw new Error("Jcode's session is not idle and current");
    const value = (await runtimeRead(client, sessionId, setting))?.enabled;
    if (!idleAndCurrent(host, attached) || typeof value !== "boolean") throw new Error("Jcode did not confirm a setting for the current idle session");
    rows.push({ id: idOf("settings", sessionId, setting), title, scope: "session", setting, value, editable: false, actions: [] });
  }
  return page(query, digest(rows), rows);
}

async function overnightPage(query: NativeReadQuery, host: Host, attached: Attached, idOf: (...parts: string[]) => string): Promise<NativeReadPage> {
  const { client, sessionId } = attached;
  if (!idleAndCurrent(host, attached)) throw new Error("Jcode's session is not idle and current");
  const data = await runtimeRead(client, sessionId, "overnight");
  if (!idleAndCurrent(host, attached) || !data) throw new Error("Jcode did not confirm Overnight status for the current idle session");
  if (data.run === null && Object.keys(data).length === 1) return page(query, digest([]), []);
  if (data.version !== 1 || typeof data.run_id !== "string" || !data.run_id || data.run_id.length > 128 ||
      (data.parent_session_id !== sessionId && data.coordinator_session_id !== sessionId)) {
    throw new Error("Jcode did not return an Overnight run for this session");
  }
  const status = data.status;
  if (status !== "running" && status !== "completed" && status !== "failed" && status !== "cancel_requested")
    throw new Error("Jcode returned an unsupported Overnight state");
  const rows: NativeRows["tasks"][] = [{ id: idOf("overnight", sessionId, data.run_id), title: "Overnight run",
    scope: "session", taskType: "background", state: status === "cancel_requested" ? "unknown" : status, actions: [] }];
  return page(query, digest(rows), rows);
}

/** Only the last assistant row of a stored turn carries native response statistics. Bound the
 *  projection, and bind each point's id to its transcript prefix. */
async function checkpointsPage(query: NativeReadQuery, host: Host, attached: Attached, idOf: (...parts: string[]) => string): Promise<NativeReadPage> {
  const { client, sessionId } = attached;
  if (!host.historyPoints || !idleAndCurrent(host, attached)) throw new Error("Jcode has no qualified idle conversation to read");
  const reply = await client.request({ req: "get_history", session_id: sessionId });
  if (!idleAndCurrent(host, attached) || reply.ev !== "history" || reply.session_id !== sessionId ||
      !Array.isArray(reply.messages) || reply.messages.length > 4096) throw new Error("Jcode did not return a bounded current history");
  const sessionRow = idOf("session", sessionId);
  const prefix = createHash("sha256");
  const rows: NativeRows["checkpoints"][] = [];
  for (const [index, m] of reply.messages.entries()) {
    if (!m || typeof m.role !== "string" || typeof m.content !== "string") throw new Error("Jcode returned a malformed history row");
    prefix.update(JSON.stringify([m.role, m.content]));
    // SDK 1.1.0 forwards this optional history field but does not yet declare it.
    const stats: Record<string, unknown> = "response_stats" in m && m.response_stats && typeof m.response_stats === "object" ? m.response_stats as Record<string, unknown> : {};
    const { input_tokens, output_tokens } = stats;
    if (m.role !== "assistant" || !m.content.trim() || ![input_tokens, output_tokens].every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) continue;
    rows.push({ id: idOf("point", sessionId, String(index), prefix.copy().digest("base64url")), title: "Conversation point",
      scope: "session", checkpointType: "conversation", sessionId: sessionRow, actions: [] });
  }
  const recent = rows.slice(-256).reverse();
  return page(query, digest([sessionRow, recent]), recent);
}

/** One line with every control, format or separator character made a space, bounded to `max` code
 *  points; undefined when nothing visible is left. */
export function oneLine(text: unknown, max: number): string | undefined {
  if (typeof text !== "string") return undefined;
  const line = text.replace(/[\p{C}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  const points = Array.from(line);
  return points.length > max ? `${points.slice(0, max - 1).join("")}\u2026` : line;
}

/** History text keeps its newlines; every other control character becomes a space. Longer text is
 *  cut at 4096 code points and marked. */
export function historyText(text: string): { text: string; cut?: true } {
  const points: string[] = [];
  for (const ch of text) {
    if (points.length === AGENT_NATIVE_HISTORY_TEXT_MAX) return { text: points.join(""), cut: true };
    points.push(ch !== "\n" && /[\p{C}\u2028\u2029]/u.test(ch) ? " " : ch);
  }
  return { text: points.join("") };
}

/** Why a session title is not taken, or undefined. A title is a label: one trimmed line of visible
 *  text that reads as neither a command nor a link. */
export function titleFault(title: unknown): string | undefined {
  if (typeof title !== "string" || oneLine(title, TITLE_MAX) !== title) return "the title must be one trimmed line of visible text, at most 120 characters";
  if (title.startsWith("/") || /:\/\//.test(title)) return "the title must not read as a command or a link";
  return undefined;
}

/** The native dispatcher of one Jcode seat, over the host's live state: a bridge recovery replaces its
 *  client, and the dispatcher reads `host.client` at each call. `cwd` is the seat's working folder; a
 *  saved session of another folder is not shown. `idle` is called when a rename releases the session,
 *  so the host drives what waited for it. */
export function jcodeNativeControls(host: Host, cwd: string, idle: () => void = () => {}): NativeDispatcher & { changed(): void } {
  const salt = randomBytes(32);
  let notify: (() => void) | undefined;
  const follow = followSeat(host, () => notify?.());
  host.nativeWatch = follow;
  /** An opaque row id: a keyed hash of the row's kind and native identity, never the native id. */
  const idOf = (...parts: string[]): string => createHmac("sha256", salt).update(JSON.stringify(parts)).digest("base64url").slice(0, 43);
  const ready = (): { client: Client; sessionId: string } => {
    const { client, sessionId } = host;
    if (!client || !sessionId || host.reconnecting) throw new Error("Jcode's session is not ready");
    return { client, sessionId };
  };
  /** The sessions of the seat's private instance in its folder, archived ones included, and the
   *  session the seat runs wherever Jcode records its folder. */
  const owned = async (client: Client, current: string): Promise<SessionInfo[]> =>
    (await client.listSessions({ includeArchived: true }))
      .filter((s) => typeof s.session_id === "string" && s.session_id !== "" && (s.working_dir === cwd || s.session_id === current));
  const sessionRow = (s: SessionInfo, current: string): NativeRows["sessions"] => {
    const mine = s.session_id === current;
    return {
      id: idOf("session", s.session_id),
      title: oneLine(s.title, TITLE_MAX) ?? "Jcode session",
      scope: "session",
      actions: mine ? [{ action: "session-rename", availability: "enabled" }] : [],
      state: mine ? "active" : s.archived === true ? "archived" : "saved",
      ...(mine ? { current: true as const } : {}),
    };
  };

  const readSessions = async (query: NativeReadQuery): Promise<NativeReadPage> => {
    const { client, sessionId } = ready();
    const listed = await owned(client, sessionId);
    settlePending(listed, sessionId);
    const rows = listed.map((s) => sessionRow(s, sessionId));
    // The seat's own session first, then by title and id, so a page order does not move between reads.
    rows.sort((a, b) => Number(b.current === true) - Number(a.current === true) || compare(a.title, b.title) || compare(a.id, b.id));
    return page(query, digest(rows), rows);
  };

  const readHistory = async (query: NativeReadQuery): Promise<NativeReadPage> => {
    const { client, sessionId } = ready();
    if (query.resourceId !== idOf("session", sessionId))
      throw new Error("Jcode reads the history of the session the seat runs only");
    const messages = await client.getHistory(sessionId);
    // The snapshot names the whole transcript as read, so a page after a new message or a rewind
    // belongs to another view.
    return page(query, digest(messages.map((m) => [m.role, m.content])), historyRows(messages, (index) => idOf("history", sessionId, String(index))));
  };

  const readSkills = async (query: NativeReadQuery): Promise<NativeReadPage> => {
    const { client, sessionId } = ready();
    const response = await runtimeRead(client, sessionId, "skills");
    const list = skillRows(response?.skills, cwd, (scope, name) => idOf("skill", scope, name));
    return page(query, digest(list), list);
  };

  const readers: Partial<Record<NativeKind, (query: NativeReadQuery) => Promise<NativeReadPage>>> = {
    sessions: readSessions,
    history: readHistory,
    checkpoints: (query) => checkpointsPage(query, host, ready(), idOf),
    extensions: readSkills,
    settings: (query) => settingsPage(query, host, ready(), idOf),
    tasks: (query) => overnightPage(query, host, ready(), idOf),
  };

  /** A rename whose outcome Jcode left unknown: Jcode answered the rename, but the title read back was
   *  not the one asked for. The next `sessions` read settles it from Jcode's own listing, while the
   *  seat still runs the same session: `applied` when the asked title is listed, refused when
   *  another is, since Jcode had already answered that rename. The settlement moves the counter. */
  let pending: { sessionId: string; title: string; settle: (o: NativeSettlement) => void } | undefined;
  const settlePending = (listed: SessionInfo[], current: string): void => {
    const p = pending;
    if (!p) return;
    pending = undefined;
    if (p.sessionId !== current) return p.settle({ status: "refused", code: "failed-precondition", reason: "the seat runs another session now" });
    const title = listed.find((s) => s.session_id === current)?.title;
    p.settle(title === p.title ? { status: "applied" } : { status: "refused", code: "failed-precondition", reason: "Jcode lists another title" });
  };

  /** Rename the seat's own session, between turns: the row must still name it, and the rename holds
   *  `driving` until Jcode answered it, so no turn starts in between. The hold spans at most three
   *  Jcode requests: the listing that checks the session, the rename, and the listing that reads the
   *  title back. The rename counts as applied only once that read shows the new title. */
  const rename = async (request: NativeActRequest, settle: (o: NativeSettlement) => void): Promise<NativeActResult> => {
    const { client, sessionId } = ready();
    if (request.resourceId !== idOf("session", sessionId)) throw new NativeRefused("not the running session");
    if (titleFault(request.args.title)) throw new NativeRefused("not a title", "bad-request");
    const title = request.args.title as string;
    if (host.turnActive || host.driving) throw new NativeRefused("a turn runs");
    host.driving = true;
    try {
      if (!(await owned(client, sessionId)).some((s) => s.session_id === sessionId)) throw new NativeRefused("session not listed");
      try {
        await client.renameSession(sessionId, title);
      } catch (e) {
        // `invalid_request` and `unknown_session` are Jcode refusing the rename before it changed anything.
        if (e instanceof HarnessError && (e.code === "invalid_request" || e.code === "unknown_session")) throw new NativeRefused("Jcode refused");
        notify?.();
        throw new Error("the rename did not answer");
      }
      // The sessions view changed: an offer from before the rename is stale from here on.
      notify?.();
      const after = (await owned(client, sessionId)).find((s) => s.session_id === sessionId);
      if (after?.title !== title) {
        pending = { sessionId, title, settle };
        throw new Error("the title read back differs");
      }
      return { status: "applied" };
    } finally {
      // A bridge recovery meanwhile owns `driving` and its own redrive, so a stale rename leaves both.
      if (host.client === client && !host.reconnecting) {
        host.driving = false;
        idle();
      }
    }
  };

  return {
    /** `extensions`, `settings`, and `tasks` depend on negotiated runtime commands. */
    get kinds(): ReadonlySet<NativeKind> {
      const kinds = new Set<NativeKind>(host.client?.supports("runtime_commands") ? ["extensions", "sessions", "history", "settings", "tasks"] : ["sessions", "history"]);
      if (host.client && host.historyPoints) kinds.add("checkpoints");
      return kinds;
    },
    actions: new Set<NativeActionName>(["session-rename"]),
    watchNative(changed) {
      notify = changed;
      follow();
    },
    changed() {
      notify?.();
    },
    async read(query) {
      follow();
      const reader = readers[query.kind];
      if (!reader) throw new Error(`Jcode does not read ${query.kind}`);
      return reader(query);
    },
    async act(request, settle) {
      follow();
      if (request.action !== "session-rename") throw new NativeRefused("not served", "unimplemented");
      return rename(request, settle);
    },
  };
}

/** The changes a seat sees on its own connection: a turn's end changes `history`, a rename or a
 *  compaction `sessions`. A new client after a bridge recovery may have missed events, and a new
 *  session id makes every earlier view stale, so either counts as a change. The host calls the
 *  returned check for each client it watches, and each read and act checks again. */
function followSeat(host: Host, changed: () => void): () => void {
  const watched = new WeakSet<object>();
  let lastSession = host.sessionId;
  let lastClient: object | undefined = host.client;
  return () => {
    const client = host.client;
    if (host.sessionId !== lastSession || (client && lastClient && client !== lastClient)) changed();
    lastSession = host.sessionId;
    lastClient = client ?? lastClient;
    if (!client || watched.has(client) || typeof client.on !== "function") return;
    watched.add(client);
    const mine = (event: unknown): boolean => (event as { session_id?: unknown })?.session_id === host.sessionId;
    for (const kind of ["turn_done", "session_renamed", "compacted"] as const) client.on(kind, (event: unknown) => { if (mine(event)) changed(); });
  };
}

/** History rows from Jcode's messages, in Jcode's order: user and assistant text only, so a tool's
 *  output, which Jcode records under its own role, is never a row. */
function historyRows(messages: readonly { role: string; content: unknown }[], idAt: (index: number) => string): NativeRows["history"][] {
  const rows: NativeRows["history"][] = [];
  messages.forEach((m, index) => {
    if (m.role !== "user" && m.role !== "assistant") return;
    if (typeof m.content !== "string") throw new Error("Jcode returned a message without text");
    rows.push({ id: idAt(index), title: m.role === "user" ? "User message" : "Assistant message", scope: "session", actions: [], role: m.role, ...historyText(m.content) });
  });
  return rows;
}

/** Skill rows from Jcode's `skills` answer, by title. All three native skill folders in
 *  the seat's working folder count as project scope. The path itself is never a field. */
function skillRows(skills: unknown, cwd: string, idOf: (scope: string, name: string) => string): NativeRows["extensions"][] {
  if (!Array.isArray(skills)) throw new Error("Jcode's `skills` answer has no skill list");
  const rows = new Map<string, NativeRows["extensions"]>();
  const projectSkills = [".jcode", ".agents", ".claude"].map(folder => join(cwd, folder, "skills") + sep);
  for (const skill of skills as { name?: unknown; description?: unknown; path?: unknown }[]) {
    const name = oneLine(skill?.name, TITLE_MAX);
    if (!name) throw new Error("Jcode listed a skill without a name");
    const description = skillDescription(skill.description);
    const path = skill.path;
    const scope = typeof path === "string" && projectSkills.some(folder => path.startsWith(folder)) ? "project" : "profile";
    const id = idOf(scope, name);
    rows.set(id, { id, title: name, ...(description ? { description } : {}), scope, actions: [], category: "skill" });
  }
  return [...rows.values()].sort((a, b) => compare(a.title, b.title) || compare(a.id, b.id));
}

/** A skill's description as a row shows it: one line, and none at all when it holds a link, an
 *  address or a path, which a row never carries. The skill's author wrote it, not Jcode. */
export function skillDescription(text: unknown): string | undefined {
  const line = oneLine(text, DESCRIPTION_MAX);
  if (!line) return undefined;
  return /[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\bmailto:|@[a-z0-9-]+\.[a-z]|(^|[\s("'`])(~|\.{1,2})?\/[^\s/]|[A-Za-z]:\\|\\\\/i.test(line) ? undefined : line;
}

/** Code unit order, the same on every host, unlike a locale's. */
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The snapshot of a view: a hash of everything its rows were built from. */
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

/** One page of `rows` from the position the last page named. A page ends at `limit` rows or before
 *  it would pass {@link PAGE_BYTES}; its `next` is the index of its first row not sent. */
export function page(query: NativeReadQuery, snapshot: string, rows: readonly NativeRow[]): NativeReadPage {
  const start = query.position === undefined ? 0 : Number(query.position);
  if (!Number.isSafeInteger(start) || start < 0) throw new Error("the page position is not one this connector issued");
  const items: NativeRow[] = [];
  let bytes = 0;
  for (let i = start; i < rows.length; i++) {
    bytes += Buffer.byteLength(JSON.stringify(rows[i])) + 1;
    if (items.length === query.limit || (items.length > 0 && bytes > PAGE_BYTES)) return { snapshot, items, next: String(i) };
    items.push(rows[i]!);
  }
  return { snapshot, items };
}
