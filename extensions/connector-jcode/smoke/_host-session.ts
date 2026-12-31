import { controlCall } from "@cotal-ai/core";

/** Ask a running host for its session, as the Manager does before it calls a start finished. Undefined while it isn't. */
export async function hostSession(path: string, token: string): Promise<string | undefined> {
  const text = await controlCall({ path, token, version: 1 }, { op: "session" }, { timeoutMs: 2_000, maxReplyBytes: 16 * 1024 }).catch(() => "{}");
  return (JSON.parse(text) as { sessionId?: string }).sessionId;
}
