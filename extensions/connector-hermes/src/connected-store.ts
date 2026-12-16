import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { BridgeRequest } from "./bridge.js";

const requireSqlite = createRequire(import.meta.url);
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
type Row = Record<string, unknown>;

export function connectedStore(home: string) {
  const { DatabaseSync: Sqlite } = requireSqlite("node:sqlite") as typeof import("node:sqlite");
  const database = new Sqlite(join(home, "state.db"), { readOnly: true });
  const sessionRow = database.prepare(`SELECT id, source, session_key, cwd, title, started_at, archived FROM sessions WHERE id = ?`);
  const routing = database.prepare(`SELECT entry_json FROM gateway_routing WHERE session_key = ? LIMIT 2`);
  const count = database.prepare(`SELECT COUNT(*) AS total, MAX(id) AS last,
    (SELECT rewind_count FROM sessions WHERE id = ?) AS rewinds FROM messages
    WHERE session_id = ? AND active = 1 AND role IN ('user','assistant') AND content <> ''`);
  const messages = database.prepare(`SELECT id AS key, role, substr(content, 1, 20000) AS content, timestamp AS at FROM messages
    WHERE session_id = ? AND active = 1 AND role IN ('user','assistant') AND content <> '' ORDER BY id LIMIT ? OFFSET ?`);

  function current(id: string, expectedRoute?: unknown): Row {
    if (!SESSION_ID.test(id)) throw new Error("Hermes supplied no valid chat identity");
    const row = sessionRow.get(id);
    if (!row || row.source === "cotal" || typeof row.session_key !== "string" || row.archived === 1)
      throw new Error("Hermes does not report this as a person-owned chat");
    if (expectedRoute !== undefined && expectedRoute !== row.session_key) throw new Error("the native Hermes route changed");
    const entries = routing.all(row.session_key);
    if (entries.length !== 1 || typeof entries[0]!.entry_json !== "string" || JSON.parse(entries[0]!.entry_json).session_id !== id)
      throw new Error("Hermes no longer routes the approved chat to that session");
    return row;
  }

  function read(id: string, args: Row, expectedRoute?: unknown): Row {
    database.exec("BEGIN");
    try {
      const row = current(id, expectedRoute);
      if (args.kind === "sessions") return { rows: [{ key: id, title: row.title, current: true, updatedAt: row.started_at }] };
      if (args.kind !== "history" || args.key !== id) throw new Error("the read names another Hermes session");
      const limit = Number(args.limit), offset = Number(args.offset);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0)
        throw new Error("invalid Hermes history position");
      const size = count.get(id, id)!;
      const version = createHash("sha256").update(JSON.stringify(size)).digest("base64url");
      return { total: size.total, version, rows: messages.all(id, limit, offset).map(({ content, ...entry }) => ({ ...entry, text: visibleText(content) })) };
    } finally { database.exec("ROLLBACK"); }
  }

  return {
    current,
    async ask(id: string, request: BridgeRequest, args: Row = {}, expectedRoute?: unknown) {
      if (request !== "native") throw new Error("connected Hermes serves no native writes");
      return read(id, args, expectedRoute);
    },
    close: () => database.close(),
  };
}

function visibleText(content: unknown): string {
  if (typeof content !== "string" || !content.startsWith("[")) return typeof content === "string" ? content : "";
  try {
    const parts: unknown = JSON.parse(content);
    if (Array.isArray(parts)) return parts.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");
  } catch { /* A literal bracketed message is plain text. */ }
  return content;
}
