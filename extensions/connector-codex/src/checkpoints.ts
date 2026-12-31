import type { NativeReadPage, NativeReadQuery } from "@cotal-ai/connector-core";
import type { NativeCheckpointRow } from "@cotal-ai/core";
import { isoSeconds } from "./native-rows.js";
import type { NativeHost } from "./native.js";

const TURN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATES = new Set(["completed", "interrupted", "failed"]);
type Summary = { id?: unknown; status?: unknown; itemsView?: unknown; items?: unknown; completedAt?: unknown };

/** Read native terminal user turns in the current idle thread. Nothing from a turn's items leaves
 * the process; a turn id is only a key for the connector's opaque row id. */
export async function checkpointPage(
  host: NativeHost, threadId: string, q: NativeReadQuery, snapshot: string, sessionId: string, idOf: (turn: string) => string,
): Promise<NativeReadPage> {
  if (!host.supportsCheckpoints || host.busy || host.thread !== threadId) throw new Error("Codex cannot read conversation points now");
  const page = await host.nativeRequest("thread/turns/list", {
    threadId, limit: q.limit, sortDirection: "desc", itemsView: "summary",
    ...(q.position === undefined ? {} : { cursor: q.position }),
  }) as { data?: unknown; nextCursor?: unknown } | undefined;
  if (!host.supportsCheckpoints || host.busy || host.thread !== threadId) throw new Error("the Codex thread changed while it was read");
  if (!Array.isArray(page?.data) || page.data.length > q.limit) throw new Error("Codex did not return a bounded turn page");
  const next = page.nextCursor;
  if (next !== null && (typeof next !== "string" || next.length === 0 || next.length > 4096 || next === q.position || page.data.length === 0))
    throw new Error("Codex returned an invalid turn cursor");
  const seen = new Set<string>();
  const items: NativeCheckpointRow[] = [];
  for (const turn of page.data as (Summary | null)[]) {
    if (!turn || typeof turn.id !== "string" || turn.id.length > 128 || turn.id.length === 0 || seen.has(turn.id) ||
        typeof turn.status !== "string" || !STATES.has(turn.status) || turn.itemsView !== "summary" || !Array.isArray(turn.items))
      throw new Error("Codex did not return terminal turn summaries");
    seen.add(turn.id);
    if (turn.status !== "completed" || !TURN_ID.test(turn.id) || !turn.items.some((item) => item?.type === "userMessage")) continue;
    const at = typeof turn.completedAt === "number" && turn.completedAt < 253402300800 ? isoSeconds(turn.completedAt) : undefined;
    items.push({ id: idOf(turn.id), title: "Conversation point", scope: "session", checkpointType: "conversation", sessionId, actions: [], ...(at ? { at } : {}) });
  }
  return { snapshot, items, ...(typeof next === "string" ? { next } : {}) };
}
