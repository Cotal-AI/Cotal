/**
 * What the thread holds of a message whose turn did not complete. Codex keeps the words a turn was given, also when the
 * model then fails or the app-server dies, so sending the message again puts one more copy into the thread. Words that
 * were steered in and that Codex had not passed on when its process died are lost. The thread's own turns tell which
 * it is (measured on codex-cli 0.145.0 and 0.180.0).
 */
import { heldAmong, type InboxItem } from "@cotal-ai/connector-core";
import { AppServerRpcError, type AppServerDriver } from "./app-server.js";

/** How many turns one request reads. A failed turn is among the newest. */
const PAGE = 20;
type Turns = { data?: { items?: { type?: string; content?: { type?: string; text?: string }[] }[] }[]; nextCursor?: string | null };

/** The receive keys of those `items` that a turn of the thread holds. Reads the newest turns first, and goes on until
 *  each one is found or the thread ends. Throws when Codex does not answer with its turns. */
export async function heldByThread(driver: Pick<AppServerDriver, "thread" | "nativeRequest">, items: readonly InboxItem[]): Promise<Set<string>> {
  const held = new Set<string>(), read = new Set<string>();
  let cursor: string | null | undefined;
  do {
    let page: Turns;
    try {
      page = await driver.nativeRequest("thread/turns/list", {
        threadId: driver.thread, limit: PAGE, sortDirection: "desc", itemsView: "full", ...(cursor ? { cursor } : {}),
      }) as Turns;
    } catch (e) {
      // A thread that has had no words yet has no turns to list.
      if (e instanceof AppServerRpcError && e.message.includes("not materialized yet")) return held;
      throw e;
    }
    if (!Array.isArray(page?.data)) throw new Error("Codex did not list the thread's turns");
    const said = page.data.flatMap((turn) => turn.items ?? []).filter((item) => item.type === "userMessage")
      .map((item) => (item.content ?? []).map((part) => part.text ?? "").join("\n"));
    for (const key of heldAmong(items, said)) held.add(key);
    cursor = page.nextCursor;
    if (cursor && read.has(cursor)) throw new Error("Codex listed the same turns again");
    if (cursor) read.add(cursor);
  } while (cursor && held.size < items.length);
  return held;
}
