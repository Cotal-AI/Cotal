import { createHmac, randomBytes } from "node:crypto";
import { AGENT_NATIVE_HISTORY_TEXT_MAX, type NativeKind, type NativeRow, type NativeRows } from "@cotal-ai/core";
import type { NativeDispatcher, NativeReadPage, NativeReadQuery } from "@cotal-ai/connector-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const kinds: ReadonlySet<NativeKind> = new Set(["extensions", "sessions", "history", "checkpoints"]);
type Session = ExtensionContext["sessionManager"];
type Entry = ReturnType<Session["getBranch"]>[number];
type Id = (...coordinates: string[]) => string;

interface PiNativeHooks {
  host(): Pick<ExtensionAPI, "getCommands"> | undefined;
  context(): ExtensionContext | undefined;
  /** The session the managed launcher selected, never a choice made by a mesh caller. */
  custody: { id: string; cwd: string };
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

function sessionRow(session: Session, id: string): NativeRows["sessions"] {
  const updated = session.getLeafEntry()?.timestamp ?? session.getHeader()?.timestamp;
  return {
    id, title: display(session.getSessionName(), "Pi session"), scope: "session", actions: [],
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

function* transcript(session: Session, sessionId: string, id: Id): Iterable<NativeRow> {
  for (const entry of session.getBranch()) {
    const row = historyRow(entry, sessionId, id);
    if (row) yield row;
  }
}

export function piNativeControls(hooks: PiNativeHooks): NativeDispatcher & { changed(): void; bind(context: ExtensionContext): void } {
  const salt = randomBytes(32);
  const id: Id = (...parts) => createHmac("sha256", salt).update(JSON.stringify(parts)).digest("base64url");
  const { custody } = hooks;
  const sessionId = id("session", custody.id);
  let launchFile: string | undefined;
  let notify: (() => void) | undefined;
  const matches = (ctx: ExtensionContext) => ctx.cwd === custody.cwd && ctx.sessionManager.getCwd() === custody.cwd &&
    ctx.sessionManager.getSessionId() === custody.id;
  return {
    kinds,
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
      if (query.kind === "extensions") {
        const rows = resources(host, id);
        return page(query, id("extensions", JSON.stringify(rows)), rows);
      }
      const session = ctx.sessionManager;
      if (!launchFile || !matches(ctx) || session.getSessionFile() !== launchFile) {
        if (query.kind === "history") throw new Error("the launch's native session is not open");
        return page(query, id(query.kind, "no-owned-session"), []);
      }
      const leaf = session.getLeafId() ?? "";
      switch (query.kind) {
        case "sessions": {
          const row = sessionRow(session, sessionId);
          return page(query, id("sessions", leaf, JSON.stringify(row)), [row]);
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
  };
}
