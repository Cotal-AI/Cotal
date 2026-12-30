import { controlCall, type ControlEndpoint } from "@cotal-ai/core";

const TIMEOUT_MS = 2_000;
const MAX_REPLY_BYTES = 16 * 1024;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The live connector names its main chat and the store it started in, over per-seat control. */
export async function savedChatAtStop(endpoint: ControlEndpoint, directory: string): Promise<{ sessionId: string; store: string } | undefined> {
  try {
    const text = await controlCall(endpoint, { op: "saved-chat", directory }, { timeoutMs: TIMEOUT_MS, maxReplyBytes: MAX_REPLY_BYTES });
    const reply = JSON.parse(text) as { ok?: unknown; sessionId?: unknown; store?: unknown };
    if (reply.ok === true && typeof reply.sessionId === "string" && SESSION_ID.test(reply.sessionId) &&
        typeof reply.store === "string" && /^[a-f0-9]{64}$/.test(reply.store)) return { sessionId: reply.sessionId, store: reply.store };
  } catch { /* The stop does not depend on getting a chat reference. */ }
  return undefined;
}

/** The conversation a running agent holds, when its connector confirms the harness's own id of it. A connector
 *  that can miss a change of conversation answers without `confirmed`, and so does one from before the field. */
export async function confirmedSession(endpoint: ControlEndpoint): Promise<string | undefined> {
  try {
    const text = await controlCall(endpoint, { op: "session" }, { timeoutMs: TIMEOUT_MS, maxReplyBytes: MAX_REPLY_BYTES });
    const reply = JSON.parse(text) as { ok?: unknown; sessionId?: unknown; confirmed?: unknown };
    if (reply.ok === true && reply.confirmed === true && typeof reply.sessionId === "string" && SESSION_ID.test(reply.sessionId)) return reply.sessionId;
  } catch { /* An agent that doesn't answer has confirmed nothing. */ }
  return undefined;
}

/**
 * Read the exact host session id from a managed connector's authenticated local control endpoint.
 *
 * Used by Pi crash recovery: the manager must reopen the exact JSONL session the child reports,
 * never guess from cwd or newest-session ordering. The query runs through the control exchange, so
 * an answer is used only from a server that proved it holds the endpoint's key. The key is per
 * launch and memory-only.
 */
export async function controlSession(endpoint: ControlEndpoint, timeoutMs = TIMEOUT_MS): Promise<string> {
  const text = await controlCall(endpoint, { op: "session" }, { timeoutMs, maxReplyBytes: MAX_REPLY_BYTES }).catch((error: Error) => {
    throw new Error(error.message === "control call timed out" ? "session query timed out" : error.message);
  });
  let reply: { ok?: unknown; sessionId?: unknown; error?: unknown };
  try {
    reply = JSON.parse(text) as typeof reply;
  } catch {
    throw new Error("session query returned malformed JSON");
  }
  if (reply.ok !== true || typeof reply.sessionId !== "string" || !reply.sessionId.trim())
    throw new Error(typeof reply.error === "string" ? reply.error : "session query returned no session id");
  return reply.sessionId;
}

/** {@link controlSession} that ends at `deadline`, a time on this process's monotonic clock
 *  (`performance.now()`): the query waits at most the time left, and a reply that arrives after the
 *  deadline proves nothing. */
export async function controlSessionBy(endpoint: ControlEndpoint, deadline: number): Promise<string> {
  const left = deadline - performance.now();
  if (left <= 0) throw new Error("session query timed out");
  const sessionId = await controlSession(endpoint, Math.min(TIMEOUT_MS, left));
  if (performance.now() > deadline) throw new Error("session query answered after its deadline");
  return sessionId;
}
