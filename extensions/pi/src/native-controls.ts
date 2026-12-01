import { createHmac, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { AGENT_NATIVE_HISTORY_TEXT_MAX, type NativeActionName, type NativeKind, type NativeRow, type NativeRows } from "@cotal-ai/core";
import { NativeRefused, type NativeDispatcher, type NativeReadPage, type NativeReadQuery } from "@cotal-ai/connector-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const kinds: ReadonlySet<NativeKind> = new Set(["extensions", "sessions", "history", "checkpoints"]);
const settingsKinds: ReadonlySet<NativeKind> = new Set([...kinds, "settings"]);
// Pi's minimum extension types predate the optional native settings getter.
type PiNativeHost = Pick<ExtensionAPI, "getCommands" | "setSessionName"> & { getSettings?(): unknown };
type Session = ExtensionContext["sessionManager"];
type Entry = ReturnType<Session["getBranch"]>[number];
type Id = (...coordinates: string[]) => string;

interface PiNativeHooks {
  host(): PiNativeHost | undefined;
  context(): ExtensionContext | undefined;
  /** The session the managed launcher selected, never a choice made by a mesh caller. */
  custody: { id: string; cwd: string; fresh: boolean };
  idle(): boolean;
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

function timestamp(value: string): string {
  return new Date(value).toISOString();
}

/** Use pi's effective skill list and group commands by their registering extension. Neither
 * command names nor source paths identify a package catalog. */
function resources(host: Pick<ExtensionAPI, "getCommands">, id: Id): NativeRows["extensions"][] {
  const rows = new Map<string, NativeRows["extensions"]>();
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
    }
  }
  return [...rows.values()].sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

function sessionRow(session: Session, id: string, canRename: boolean, saved: boolean): NativeRows["sessions"] {
  const updated = session.getLeafEntry()?.timestamp ?? session.getHeader()?.timestamp;
  const actions: NativeRows["sessions"]["actions"] = canRename ? [saved
    ? { action: "session-rename", availability: "enabled" }
    : { action: "session-rename", availability: "locked", reason: "pi has no regular saved journal for this session" }] : [];
  return {
    id, title: display(session.getSessionName(), "Pi session"), scope: "session", actions,
    state: "active", current: true, ...(updated === undefined ? {} : { updatedAt: timestamp(updated) }),
  };
}

function journalStat(file: string): string {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1n ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : "";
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

function* transcript(session: Session, sessionId: string, id: Id): Iterable<NativeRow> {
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

export function piNativeControls(hooks: PiNativeHooks): NativeDispatcher & { changed(): void; bind(context: ExtensionContext): void } {
  const salt = randomBytes(32);
  const id: Id = (...parts) => createHmac("sha256", salt).update(JSON.stringify(parts)).digest("base64url");
  const { custody } = hooks;
  const sessionId = id("session", custody.id);
  let launchFile: string | undefined;
  let observedSession: string | undefined;
  let notify: (() => void) | undefined;
  const matches = (ctx: ExtensionContext) => ctx.cwd === custody.cwd && ctx.sessionManager.getCwd() === custody.cwd &&
    ctx.sessionManager.getSessionId() === custody.id;
  const ownedFile = (ctx: ExtensionContext) => launchFile && matches(ctx) && ctx.sessionManager.getSessionFile() === launchFile ? launchFile : undefined;
  const currentSession = (session: Session, file: string) => {
    const journal = custody.fresh ? journalStat(file) : "";
    const row = sessionRow(session, sessionId, custody.fresh, journal !== "");
    return { row, snapshot: id("sessions", session.getLeafId() ?? "", session.getSessionName() ?? "", journal, JSON.stringify(row)) };
  };
  return {
    get kinds() { return typeof hooks.host()?.getSettings === "function" ? settingsKinds : kinds; },
    ...(custody.fresh ? { actions: new Set<NativeActionName>(["session-rename"]) } : {}),
    watchNative(changed) { notify = changed; },
    changed() { notify?.(); },
    bind(context) {
      if (launchFile === undefined && matches(context)) launchFile = context.sessionManager.getSessionFile();
      notify?.();
    },
    async read(query) {
      const ctx = hooks.context();
      const host = hooks.host();
      if (!ctx || !host) throw new Error("pi has not started its native session");
      const file = ownedFile(ctx);
      if (query.kind === "extensions") {
        const rows = file ? resources(host, id) : [];
        return page(query, id("extensions", JSON.stringify(rows)), rows);
      }
      const session = ctx.sessionManager;
      if (!file) {
        if (query.kind === "history" || query.kind === "settings") throw new Error("the launch's native session is not open");
        return page(query, id(query.kind, "no-owned-session"), []);
      }
      if (query.kind === "settings") return settingsPage(query, host, sessionId, id);
      const leaf = session.getLeafId() ?? "";
      switch (query.kind) {
        case "sessions": {
          const { row, snapshot } = currentSession(session, file);
          observedSession = snapshot;
          return page(query, snapshot, [row]);
        }
        case "history":
          if (query.resourceId !== sessionId) throw new Error("the requested history is not the launch's native session");
          return page(query, id("history", sessionId, leaf), transcript(session, sessionId, id));
        case "checkpoints":
          return page(query, id("checkpoints", sessionId, leaf), checkpoints(session, sessionId, id));
        default:
          throw new Error("pi does not serve this native kind");
      }
    },
    async act(request) {
      const ctx = hooks.context();
      const host = hooks.host();
      const file = ctx && ownedFile(ctx);
      if (!custody.fresh || request.action !== "session-rename" || request.resourceId !== sessionId || !ctx || !host || !file)
        throw new NativeRefused("the requested session is not the launch's native session", "not-found");
      const title = request.args.title;
      if (typeof title !== "string" || title !== display(title, "") || !title || title.startsWith("/") || /:\/\//u.test(title))
        throw new NativeRefused("use a plain session title without leading or trailing whitespace, a slash command or a URL", "bad-request");
      if (!hooks.idle() || !ctx.isIdle() || ctx.hasPendingMessages()) throw new NativeRefused("wait for pi to finish its turn");
      const session = ctx.sessionManager;
      const { row, snapshot } = currentSession(session, file);
      if (snapshot !== observedSession || row.actions[0]?.availability !== "enabled")
        throw new NativeRefused("the saved session changed; read it again");
      // The embedded write and native read-back are synchronous and run against the same open manager.
      if (session.getSessionName() !== title) {
        host.setSessionName(title);
        const entry = session.getLeafEntry();
        if (entry?.type !== "session_info" || entry.name !== title || session.getSessionName() !== title)
          throw new Error("pi did not confirm the session rename");
      }
      return { status: "applied" };
    },
  };
}
