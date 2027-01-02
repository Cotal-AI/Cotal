import { createHmac, randomBytes } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { AGENT_NATIVE_HISTORY_TEXT_MAX, type NativeActionName, type NativeKind, type NativeRow, type NativeRows } from "@cotal-ai/core";
import { NativeRefused, type NativeDispatcher, type NativeReadPage, type NativeReadQuery } from "@cotal-ai/connector-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { piPackages } from "./pi-packages.js";

const kinds: ReadonlySet<NativeKind> = new Set(["extensions", "sessions", "history", "checkpoints"]);
const settingsKinds: ReadonlySet<NativeKind> = new Set([...kinds, "settings"]);
const nativeActions: ReadonlySet<NativeActionName> = new Set(["session-rename"]);
const MAX_SAVED_SESSIONS = 256;
const MAX_SAVED_BYTES = 8n * 1024n * 1024n;

// Pi's minimum extension types predate the optional native settings getter.
type PiNativeHost = Pick<ExtensionAPI, "getCommands"> & {
  getSettings?(): unknown;
  setSessionName?(name: string): void;
};
type Session = ExtensionContext["sessionManager"];
type Entry = ReturnType<Session["getBranch"]>[number];
type Id = (...coordinates: string[]) => string;

export interface PiNativeHooks {
  host(): PiNativeHost | undefined;
  context(): ExtensionContext | undefined;
  /** The session or directory the managed launcher selected; absent on a connected host. */
  custody?: { id?: string; cwd: string };
  idle?(): boolean;
}

interface ActiveSession {
  readonly nativeId: string;
  readonly rowId: string;
  readonly cwd: string;
  readonly file: string | undefined;
}

interface SavedRecord {
  readonly path: string;
  readonly nativeId: string;
  readonly cwd: string;
  readonly sessionDir: string;
  readonly stamp: string;
}

function display(value: string | undefined, otherwise: string): string {
  if (value === undefined) return otherwise;
  const label: string[] = [];
  for (const ch of value.trim()) {
    if (label.length === 120) break;
    label.push(/\p{C}|\u2028|\u2029/u.test(ch) ? " " : ch);
  }
  return label.join("").trim() || otherwise;
}

function safeTitle(value: string | undefined, secrets: readonly string[]): string {
  const shown = display(value, "");
  if (!shown) return "Pi session";
  return secrets.some((secret) => secret.length > 0 && shown.includes(secret)) ? "Pi session" : shown;
}

function timestamp(value: string): string {
  return new Date(value).toISOString();
}

function journalState(file: string | undefined, maxBytes?: bigint): { valid: boolean; stamp: string } {
  if (!file) return { valid: true, stamp: "memory" };
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return { valid: maxBytes === undefined, stamp: "unflushed" };
  if (!stat.isFile() || stat.nlink !== 1n) return { valid: false, stamp: "irregular" };
  if (maxBytes !== undefined && (stat.size <= 0n || stat.size > maxBytes)) return { valid: false, stamp: "oversized" };
  return { valid: true, stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` };
}

/** Use pi's effective skill list and group commands by their registering extension. Neither
 * command names nor source paths identify a package catalog. */
function resources(host: Pick<ExtensionAPI, "getCommands">, id: Id): NativeRows["extensions"][] {
  const rows = new Map<string, NativeRows["extensions"]>();
  const commands = new Map<string, Set<string>>();
  for (const command of host.getCommands()) {
    const source = command.sourceInfo;
    const scope = source?.scope === "project" ? "project" : source?.scope === "user" ? "profile" : "session";
    if (command.source === "skill" && command.name.startsWith("skill:")) {
      const name = command.name.slice("skill:".length);
      const key = id("skill", source?.path ?? "", name);
      rows.set(key, { id: key, title: display(name, "Skill"), scope, category: "skill", actions: [] });
    } else if (command.source === "extension" && source?.path) {
      const key = id("extension", source.path);
      rows.set(key, { id: key, title: "Extension", scope, category: "extension", actions: [] });
      // A command can have a path-like name. Only short command identifiers are suitable labels.
      if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(command.name)) {
        const names = commands.get(key) ?? new Set<string>();
        names.add(command.name);
        commands.set(key, names);
      }
    }
  }
  for (const [key, names] of commands) {
    rows.get(key)!.description = `Commands: ${[...names].sort().slice(0, 3).map((name) => `/${name}`).join(", ")}`;
  }
  return [...rows.values()].sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

function sessionRow(session: Session, id: string, writable: boolean): NativeRows["sessions"] {
  const updated = session.getLeafEntry()?.timestamp ?? session.getHeader()?.timestamp;
  const actions: NativeRows["sessions"]["actions"] = [writable
    ? { action: "session-rename", availability: "enabled" }
    : { action: "session-rename", availability: "locked", reason: "pi has no regular journal for this session" }];
  return {
    id, title: display(session.getSessionName(), "Pi session"), scope: "session", actions,
    state: "active", current: true, ...(updated === undefined ? {} : { updatedAt: timestamp(updated) }),
  };
}

/** Only text from native user/assistant entries, never tool, custom, image or thinking payloads. */
function historyRow(entry: Entry, sessionId: string, id: Id): NativeRows["history"] | undefined {
  if (entry.type !== "message") return undefined;
  const { role } = entry.message;
  if (role !== "user" && role !== "assistant") return undefined;
  if (!("content" in entry.message)) throw new Error("pi returned a message without content");
  const body = historyText(entry.message.content);
  if (!body) return undefined;
  return {
    id: id("history", sessionId, entry.id), title: role === "user" ? "User message" : "Assistant message",
    scope: "session", actions: [], role, ...body, at: timestamp(entry.timestamp),
  };
}

function historyText(content: unknown): { text: string; cut?: true } | undefined {
  const chunks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(chunks)) throw new Error("pi returned an invalid message body");
  const bounded: string[] = [];
  let seen = false;
  for (const part of chunks as { type?: unknown; text?: unknown }[]) {
    if (part.type !== "text") continue;
    if (typeof part.text !== "string") throw new Error("pi returned a message with an invalid text block");
    if (seen) bounded.push("\n");
    seen = true;
    for (const ch of part.text) {
      if (bounded.length > AGENT_NATIVE_HISTORY_TEXT_MAX) break;
      bounded.push(ch !== "\n" && /\p{C}|\u2028|\u2029/u.test(ch) ? " " : ch);
    }
    if (bounded.length > AGENT_NATIVE_HISTORY_TEXT_MAX)
      return { text: bounded.slice(0, AGENT_NATIVE_HISTORY_TEXT_MAX).join(""), cut: true };
  }
  return seen ? { text: bounded.join("") } : undefined;
}

function* checkpoints(session: Session, sessionId: string, id: Id): Iterable<NativeRows["checkpoints"]> {
  for (const entry of session.getBranch().reverse()) {
    if (entry.type !== "compaction" && entry.type !== "branch_summary" && !(entry.type === "message" && entry.message.role === "user")) continue;
    yield {
      id: id("checkpoint", sessionId, entry.id), title: entry.type === "compaction" ? "Compaction" : "Conversation point",
      scope: "session", actions: [], checkpointType: "conversation", at: timestamp(entry.timestamp), sessionId,
    };
  }
}

/** Build a page from current native coordinates. Cursors never hold a second copy of the transcript. */
function page(query: NativeReadQuery, snapshot: string, rows: Iterable<NativeRow>): NativeReadPage {
  const start = query.position === undefined ? 0 : Number(query.position);
  const items: NativeRow[] = [];
  let index = 0;
  let bytes = 0;
  for (const row of rows) {
    if (index++ < start) continue;
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (items.length >= query.limit || bytes > 160 * 1024) return { snapshot, items, next: String(index - 1) };
    items.push(row);
  }
  return { snapshot, items };
}

function* transcript(session: Pick<Session, "getBranch">, sessionId: string, id: Id): Iterable<NativeRow> {
  for (const entry of session.getBranch()) {
    const row = historyRow(entry, sessionId, id);
    if (row) yield row;
  }
}

function settingsPage(query: NativeReadQuery, host: PiNativeHost, sessionId: string, id: Id): NativeReadPage {
  const settings = typeof host.getSettings === "function" ? host.getSettings() : undefined;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("pi did not report its settings");
  const values = settings as Record<string, unknown>;
  const rows: NativeRows["settings"][] = [];
  for (const [key, setting, title] of [
    ["compaction", "auto-compaction", "Automatic compaction"],
    ["retry", "auto-retry", "Automatic retry"],
  ] as const) {
    const group = values[key];
    if (!group || typeof group !== "object" || Array.isArray(group) || !("enabled" in group) || typeof group.enabled !== "boolean") continue;
    rows.push({ id: id("setting", sessionId, setting), title, scope: "session", setting, value: group.enabled, editable: false, actions: [] });
  }
  return page(query, id("settings", sessionId, JSON.stringify(rows)), rows);
}

/** The saved sessions of the active session's directory, and the records their rows name. The caller
 *  replaces its lookup with `records` only once the lane admits the page. */
async function listConnectedSavedSessions(
  session: Session, active: ActiveSession, id: Id,
): Promise<{ rows: NativeRows["sessions"][]; records: Map<string, SavedRecord> }> {
  const sessionDir = typeof session.getSessionDir === "function" ? session.getSessionDir() : "";
  const records = new Map<string, SavedRecord>();
  if (!sessionDir || !isAbsolute(sessionDir) || !existsSync(sessionDir)) return { rows: [], records };
  const { SessionManager } = await piPackages().codingAgent();
  const listed = await SessionManager.list(active.cwd, sessionDir);
  const home = homedir();
  const rows: NativeRows["sessions"][] = [];
  for (const entry of listed) {
    if (rows.length >= MAX_SAVED_SESSIONS) break;
    if (!entry.id || entry.id === active.nativeId || entry.path === active.file || entry.cwd !== active.cwd) continue;
    if (!isAbsolute(entry.path) || !entry.path.endsWith(".jsonl")) continue;
    const journal = journalState(entry.path, MAX_SAVED_BYTES);
    if (!journal.valid) continue;
    const rowId = id("session", entry.id);
    records.set(rowId, { path: entry.path, nativeId: entry.id, cwd: active.cwd, sessionDir, stamp: journal.stamp });
    rows.push({
      id: rowId,
      title: safeTitle(entry.name, [entry.id, active.cwd, sessionDir, home]),
      scope: "project",
      actions: [],
      state: "saved",
      updatedAt: entry.modified.toISOString(),
    });
  }
  return { rows, records };
}

async function readSavedHistory(query: NativeReadQuery, record: SavedRecord, id: Id): Promise<NativeReadPage> {
  const journal = journalState(record.path, MAX_SAVED_BYTES);
  if (!journal.valid || journal.stamp !== record.stamp) throw new Error("the saved session changed since it was listed");
  const { SessionManager } = await piPackages().codingAgent();
  const opened = SessionManager.open(record.path, record.sessionDir, record.cwd);
  if (opened.getSessionId() !== record.nativeId || opened.getCwd() !== record.cwd)
    throw new Error("the saved session header does not match the listed session");
  return page(query, id("history", query.resourceId!, record.stamp), transcript(opened, query.resourceId!, id));
}

export function piNativeControls(hooks: PiNativeHooks): NativeDispatcher & { changed(): void; bind(context: ExtensionContext): void } {
  const salt = randomBytes(32);
  const id: Id = (...parts) => createHmac("sha256", salt).update(JSON.stringify(parts)).digest("base64url");
  const { custody } = hooks;
  let pinnedId = custody?.id;
  let launchFile: string | undefined;
  let boundId: string | undefined;
  let boundCwd: string | undefined;
  let observedSession: { rowId: string; stamp: string } | undefined;
  const savedFiles = new Map<string, SavedRecord>();
  let notify: (() => void) | undefined;

  const matchesCustody = (ctx: ExtensionContext): boolean =>
    custody !== undefined && ctx.cwd === custody.cwd && ctx.sessionManager.getCwd() === custody.cwd &&
    (pinnedId === undefined || ctx.sessionManager.getSessionId() === pinnedId);

  const activeSession = (ctx: ExtensionContext): ActiveSession | undefined => {
    const nativeId = ctx.sessionManager.getSessionId();
    const cwd = ctx.sessionManager.getCwd() || ctx.cwd;
    if (!nativeId || !cwd) return undefined;
    if (custody) {
      if (!pinnedId || !launchFile || !matchesCustody(ctx) || ctx.sessionManager.getSessionFile() !== launchFile) return undefined;
      return { nativeId: pinnedId, rowId: id("session", pinnedId), cwd: custody.cwd, file: launchFile };
    }
    if (boundId !== undefined && (nativeId !== boundId || cwd !== boundCwd)) return undefined;
    return { nativeId, rowId: id("session", nativeId), cwd, file: ctx.sessionManager.getSessionFile() || undefined };
  };

  return {
    get kinds() { return typeof hooks.host()?.getSettings === "function" ? settingsKinds : kinds; },
    actions: nativeActions,
    watchNative(changed) { notify = changed; },
    changed() { notify?.(); },
    bind(context) {
      if (custody) {
        if (matchesCustody(context)) {
          pinnedId ??= context.sessionManager.getSessionId();
          if (launchFile === undefined) launchFile = context.sessionManager.getSessionFile();
        }
      } else {
        boundId = context.sessionManager.getSessionId();
        boundCwd = context.sessionManager.getCwd() || context.cwd;
        savedFiles.clear();
        observedSession = undefined;
      }
      notify?.();
    },
    async read(query) {
      const ctx = hooks.context();
      const host = hooks.host();
      if (!ctx || !host) throw new Error("pi has not started its native session");
      const active = activeSession(ctx);
      if (query.kind === "extensions") {
        const rows = active ? resources(host, id) : [];
        return page(query, id("extensions", JSON.stringify(rows)), rows);
      }
      const session = ctx.sessionManager;
      if (!active) {
        if (query.kind === "history" || query.kind === "settings") throw new Error("the active native session is not open");
        return page(query, id(query.kind, "no-owned-session"), []);
      }
      if (query.kind === "settings") return settingsPage(query, host, active.rowId, id);
      const leaf = session.getLeafId() ?? "";
      switch (query.kind) {
        case "sessions": {
          const journal = journalState(active.file);
          const current = sessionRow(session, active.rowId, journal.valid);
          const saved = custody ? { rows: [], records: new Map<string, SavedRecord>() } : await listConnectedSavedSessions(session, active, id);
          if (hooks.context() !== ctx || ctx.sessionManager.getSessionId() !== active.nativeId)
            throw new Error("the pi session changed during the read");
          const stamp = id("active-session", active.nativeId, leaf, session.getSessionName() ?? "", journal.stamp);
          const rows = [current, ...saved.rows];
          // The rename's freshness stamp and the saved-session records change together, and only once
          // the lane admits this page.
          const commit = (): void => {
            observedSession = { rowId: active.rowId, stamp };
            savedFiles.clear();
            for (const [k, v] of saved.records) savedFiles.set(k, v);
          };
          return { ...page(query, id("sessions", stamp, JSON.stringify(rows)), rows), commit };
        }
        case "history": {
          if (query.resourceId === active.rowId)
            return page(query, id("history", active.rowId, leaf), transcript(session, active.rowId, id));
          const saved = !custody && query.resourceId ? savedFiles.get(query.resourceId) : undefined;
          if (!saved) throw new Error("the requested history is not in this sessions view");
          const out = await readSavedHistory(query, saved, id);
          if (hooks.context() !== ctx || ctx.sessionManager.getSessionId() !== active.nativeId)
            throw new Error("the pi session changed during the read");
          return out;
        }
        case "checkpoints":
          return page(query, id("checkpoints", active.rowId, leaf), checkpoints(session, active.rowId, id));
        default:
          throw new Error("pi does not serve this native kind");
      }
    },
    async act(request) {
      if (request.action !== "session-rename") throw new NativeRefused("pi does not serve this action", "unimplemented");
      const ctx = hooks.context();
      const host = hooks.host();
      const active = ctx ? activeSession(ctx) : undefined;
      if (!ctx || !host || !active || request.resourceId !== active.rowId)
        throw new NativeRefused("the requested session is not the active native session", "not-found");
      if (typeof host.setSessionName !== "function")
        throw new NativeRefused("this pi host does not support session rename", "unimplemented");
      const title = request.args.title;
      if (typeof title !== "string" || title !== display(title, "") || !title || title.startsWith("/") || /[a-z][a-z0-9+.-]*:\/\//iu.test(title))
        throw new NativeRefused("use a plain session title without leading or trailing whitespace, a slash command or a URL", "bad-request");
      if ((hooks.idle && !hooks.idle()) || !ctx.isIdle() || ctx.hasPendingMessages?.() === true)
        throw new NativeRefused("wait for pi to finish its turn", "failed-precondition");
      const session = ctx.sessionManager;
      const journal = journalState(active.file);
      const stamp = id("active-session", active.nativeId, session.getLeafId() ?? "", session.getSessionName() ?? "", journal.stamp);
      if (!journal.valid || !observedSession || observedSession.rowId !== active.rowId || observedSession.stamp !== stamp)
        throw new NativeRefused("the session changed since it was read; read sessions again", "failed-precondition");
      if (session.getSessionName() !== title) {
        host.setSessionName(title);
        const entry = session.getLeafEntry();
        if (entry?.type !== "session_info" || entry.name !== title || session.getSessionName() !== title)
          throw new Error("pi did not confirm the session rename");
      }
      observedSession = undefined;
      notify?.();
      return { status: "applied" };
    },
  };
}
