import { AGENT_NATIVE_HISTORY_TEXT_MAX, type NativeRows } from "@cotal-ai/core";
import { MAX_NATIVE_ROWS, array, identity, object, time, type NativeHeader } from "./native-rows2.js";

type HistoryRow = NativeRows["history"];
const SOURCE_PAGE = 128;
const UNSAFE_HISTORY_CHAR = /\p{C}|\u{2028}|\u{2029}/u;

export function historyBody(message: Record<string, unknown>, role: HistoryRow["role"]): Pick<HistoryRow, "text" | "cut"> | undefined {
  const blocks = role === "user" ? [{ type: "text", text: message.text }]
    : message.content === undefined ? [] : array(message.content).map(object);
  const points: string[] = [];
  for (const block of blocks) {
    if (block.type !== "text") continue;
    if (typeof block.text !== "string") throw new Error("OpenCode returned an invalid message text block");
    if (points.length && block.text) points.push("\n");
    for (const ch of block.text) {
      if (points.length >= AGENT_NATIVE_HISTORY_TEXT_MAX) return { text: points.slice(0, AGENT_NATIVE_HISTORY_TEXT_MAX).join(""), cut: true };
      points.push(ch !== "\n" && UNSAFE_HISTORY_CHAR.test(ch) ? " " : ch);
    }
  }
  return points.length ? { text: points.join("") } : undefined;
}

type Get = (path: string) => Promise<unknown>;

/** Read the private server's cursor in newest-first order, with one bound on all native records. */
async function* historyRecords(get: Get, sessionId: string) {
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ limit: String(SOURCE_PAGE), ...(cursor === undefined ? { order: "desc" } : { cursor }) });
    const reply = object(await get(`/api/session/${encodeURIComponent(sessionId)}/message?${query}`));
    const records = array(reply.data);
    if (records.length > SOURCE_PAGE || seen.size + records.length > MAX_NATIVE_ROWS) {
      throw new Error("OpenCode returned an oversized history view");
    }
    for (const raw of records) {
      const message = object(raw);
      const id = identity(message.id);
      if (seen.has(id)) throw new Error("OpenCode repeated a history record");
      seen.add(id);
      yield { message, id };
    }
    const next = object(reply.cursor).next;
    cursor = next === undefined || next === null ? undefined : identity(next);
    if (cursor) {
      if (!records.length || cursors.has(cursor)) throw new Error("OpenCode did not advance its history cursor");
      cursors.add(cursor);
    }
  } while (cursor);
}

export async function openCodeHistoryRows(get: Get, sessionId: string,
  header: (kind: "history", key: string, title: string, scope: "session") => NativeHeader): Promise<HistoryRow[]> {
  const rows: HistoryRow[] = [];
  for await (const { message, id } of historyRecords(get, sessionId)) {
    const role = message.type;
    if (role !== "user" && role !== "assistant") continue;
    const body = historyBody(message, role);
    if (!body) continue;
    const at = time(object(message.time).created);
    rows.push({ ...header("history", JSON.stringify([sessionId, id]), role === "user" ? "User message" : "Assistant message", "session"),
      role, ...body, ...(at === undefined ? {} : { at }) });
  }
  return rows;
}

/** A stored user message is a native conversation boundary, not a file snapshot. */
export async function openCodeCheckpointRows(get: Get, sessionId: string, sessionRowId: string,
  header: (kind: "checkpoints", key: string, title: string, scope: "session") => NativeHeader): Promise<NativeRows["checkpoints"][]> {
  const rows: NativeRows["checkpoints"][] = [];
  for await (const { message, id } of historyRecords(get, sessionId)) {
    if (message.type !== "user") continue;
    const at = time(object(message.time).created);
    rows.push({ ...header("checkpoints", JSON.stringify([sessionId, id]), "Conversation point", "session"),
      checkpointType: "conversation", sessionId: sessionRowId, ...(at === undefined ? {} : { at }) });
  }
  return rows;
}
