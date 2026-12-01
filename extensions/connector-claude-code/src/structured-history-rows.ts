import { AGENT_NATIVE_HISTORY_TEXT_MAX, type NativeRows } from "@cotal-ai/core";
import { isClaudeSessionId } from "./saved-session-record.js";

const UNSAFE_HISTORY_CHAR = /\p{C}|\u2028|\u2029/u;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function historyText(content: unknown): { text: string; cut?: true } | undefined {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(blocks)) throw new Error("Claude Code returned an invalid message body");
  const points: string[] = [];
  let found = false;
  for (const raw of blocks) {
    const block = object(raw);
    if (!block || typeof block.type !== "string") throw new Error("Claude Code returned an invalid message block");
    if (block.type !== "text") continue;
    if (typeof block.text !== "string") throw new Error("Claude Code returned an invalid text block");
    if (found) points.push("\n");
    found = true;
    for (const ch of block.text) {
      if (points.length > AGENT_NATIVE_HISTORY_TEXT_MAX) break;
      points.push(ch !== "\n" && UNSAFE_HISTORY_CHAR.test(ch) ? " " : ch);
    }
    if (points.length > AGENT_NATIVE_HISTORY_TEXT_MAX) {
      return { text: points.slice(0, AGENT_NATIVE_HISTORY_TEXT_MAX).join(""), cut: true };
    }
  }
  return found ? { text: points.join("") } : undefined;
}

/** Project an SDK row from an already scoped, private transcript copy. Never use the native
 * identifier, payload metadata, or title as a public coordinate. */
export function claudeHistoryRow(raw: unknown, sessionId: string, rowId: (uuid: string) => string): NativeRows["history"] | undefined {
  const row = object(raw);
  if (!row || row.session_id !== sessionId || !isClaudeSessionId(row.uuid)) {
    throw new Error("Claude Code returned a message outside the expected session");
  }
  if (row.type === "system") return undefined;
  if (row.type !== "user" && row.type !== "assistant") throw new Error("Claude Code returned an invalid message role");
  const message = object(row.message);
  if (message?.role !== row.type) throw new Error("Claude Code returned a mismatched message role");
  const body = historyText(message.content);
  if (!body) return undefined;
  return {
    id: rowId(row.uuid), title: row.type === "user" ? "User message" : "Assistant message",
    scope: "session", actions: [], role: row.type, ...body,
  };
}
