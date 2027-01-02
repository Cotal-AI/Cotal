import type { NativeTaskRow } from "@cotal-ai/core";
import type { NativeHost } from "./native.js";

/** The most rows one native list is read for. */
export const NATIVE_PAGE = 100;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** The rows of a list that Codex answered whole. */
export function checkedPage(reply: unknown, method: string): unknown[] {
  const page = record(reply);
  if (!Array.isArray(page?.data) || page.data.length > NATIVE_PAGE || page.nextCursor != null)
    throw new Error(`${method} did not return one bounded thread list`);
  return page.data;
}

/** Use Codex's intersection of loaded threads and direct children, never its unbounded history. */
export async function activeSubagentRows(host: NativeHost, thread: string, idOf: (child: string) => string): Promise<NativeTaskRow[]> {
  if (!host.supportsSubagentTasks) return [];
  const loaded = checkedPage(await host.nativeRequest("thread/loaded/list", { limit: NATIVE_PAGE }), "thread/loaded/list");
  if (!loaded.every((id): id is string => typeof id === "string" && id.length > 0)) throw new Error("invalid loaded Codex thread id");
  if (loaded.length === 0) return [];
  if (host.thread !== thread) throw new Error("the Codex thread changed during the subagent read");
  const ids = new Set(loaded);
  const children = checkedPage(await host.nativeRequest("thread/list", {
    parentThreadId: thread, includedThreadIds: loaded, archived: false, limit: NATIVE_PAGE,
  }), "thread/list");
  const rows: NativeTaskRow[] = [];
  for (const item of children) {
    const row = record(item);
    const id = row?.id;
    if (row?.parentThreadId !== thread || typeof id !== "string" || !ids.delete(id))
      throw new Error("Codex returned a thread outside the loaded direct children");
    const spawn = record(record(record(row.source)?.subAgent)?.thread_spawn);
    if (spawn?.parent_thread_id !== thread || record(row.status)?.type !== "active") continue;
    rows.push({ id: idOf(id), title: "Subagent", scope: "session", actions: [], taskType: "agent", state: "running" });
  }
  return rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
