import type { BackgroundWork } from "@cotal-ai/connector-core";
import type { NativeHost } from "./native.js";
import { checkedPage, NATIVE_PAGE } from "./native-subagents.js";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** What Codex goes on with after a turn of `thread`: its background terminals, the subagents it started, and the
 *  terminals of a subagent whose turn has ended, which Codex lists under the subagent's own thread. A loaded thread
 *  that Codex does not name as a direct child of this one leaves the answer open. */
export async function codexBackgroundWork(host: Pick<NativeHost, "nativeRequest">, thread: string): Promise<BackgroundWork> {
  const commandRuns = async (threadId: string): Promise<boolean> =>
    checkedPage(await host.nativeRequest("thread/backgroundTerminals/list", { threadId, limit: NATIVE_PAGE }), "thread/backgroundTerminals/list").length > 0;
  if (await commandRuns(thread)) return "command";
  const loaded = checkedPage(await host.nativeRequest("thread/loaded/list", { limit: NATIVE_PAGE }), "thread/loaded/list");
  const others = new Set(loaded);
  if (!others.delete(thread)) return "unknown";
  if (others.size === 0) return "none";
  const children = checkedPage(await host.nativeRequest("thread/list", {
    parentThreadId: thread, includedThreadIds: loaded, archived: false, limit: NATIVE_PAGE,
  }), "thread/list").map(record);
  if (children.some((child) => child?.parentThreadId === thread && record(child.status)?.type === "active")) return "task";
  // One at a time: the seat sends Codex only a few native reads at once, and one it refuses would leave this open.
  for (const child of children) {
    if (child?.parentThreadId !== thread || record(child.status)?.type !== "idle" || typeof child.id !== "string") continue;
    if (await commandRuns(child.id)) return "command";
    others.delete(child.id);
  }
  return others.size === 0 ? "none" : "unknown";
}
