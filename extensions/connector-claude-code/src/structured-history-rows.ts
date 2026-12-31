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

function scopedMessage(raw: unknown, sessionId: string): Record<string, unknown> & { uuid: string } {
  const row = object(raw);
  if (!row || row.session_id !== sessionId || !isClaudeSessionId(row.uuid)) {
    throw new Error("Claude Code returned a message outside the expected session");
  }
  return row as Record<string, unknown> & { uuid: string };
}

/** Project an SDK row from an already scoped, private transcript copy. Never use the native
 * identifier, payload metadata, or title as a public coordinate. */
export function claudeHistoryRow(raw: unknown, sessionId: string, rowId: (uuid: string) => string): NativeRows["history"] | undefined {
  const row = scopedMessage(raw, sessionId);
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

/** A conversation point must be both a confirmed input of this seat and a persisted root user
 * message. Tool results, compact summaries and unconfirmed inputs never become points. */
export function claudeCheckpointRow(raw: unknown, threadId: string, inputs: ReadonlySet<string>, sessionId: string,
  rowId: (uuid: string) => string): NativeRows["checkpoints"] | undefined {
  const row = scopedMessage(raw, threadId);
  if (!inputs.has(row.uuid)) return undefined;
  if (row.type !== "user" || row.parent_tool_use_id !== null || row.parent_agent_id !== null || object(row.message)?.role !== "user") {
    throw new Error("Claude Code returned an invalid conversation point");
  }
  return { id: rowId(row.uuid), title: "Conversation point", scope: "session", actions: [], checkpointType: "conversation", sessionId };
}
