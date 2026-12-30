import type { BackgroundWork } from "@cotal-ai/connector-core";
import type { NativeHost } from "./native.js";
import { checkedPage, NATIVE_PAGE } from "./native-subagents.js";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** What Codex goes on with after a turn of `thread`: its background terminals and the subagents it started. A loaded
 *  thread that Codex does not name as a direct child of this one leaves the answer open. */
export async function codexBackgroundWork(host: Pick<NativeHost, "nativeRequest">, thread: string): Promise<BackgroundWork> {
  const terminals = checkedPage(await host.nativeRequest("thread/backgroundTerminals/list", { threadId: thread, limit: NATIVE_PAGE }), "thread/backgroundTerminals/list");
  if (terminals.length > 0) return "command";
  const loaded = checkedPage(await host.nativeRequest("thread/loaded/list", { limit: NATIVE_PAGE }), "thread/loaded/list");
  const others = new Set(loaded);
  if (!others.delete(thread)) return "unknown";
  if (others.size === 0) return "none";
  const children = checkedPage(await host.nativeRequest("thread/list", {
    parentThreadId: thread, includedThreadIds: loaded, archived: false, limit: NATIVE_PAGE,
  }), "thread/list").map(record);
  if (children.some((child) => child?.parentThreadId === thread && record(child.status)?.type === "active")) return "task";
  for (const child of children) if (child?.parentThreadId === thread && record(child.status)?.type === "idle") others.delete(child.id);
  return others.size === 0 ? "none" : "unknown";
}
