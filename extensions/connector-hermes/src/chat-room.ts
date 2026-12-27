/**
 * Which of an agent's messages Hermes has room for. While a turn runs, the gateway holds one more message of
 * the same chat, and it can lose any further one. So the bridge asks the adapter before it takes a message and
 * pushes it. One that finds no room stays in the agent's inbox and gets a turn of its own, in the order of its
 * chat, when the turns before it have ended.
 */

/** How soon to look again whether a chat has room. */
const LOOK_MS = 250;

/** `ask` is the adapter's answer about a message, and `resume` runs when it is time to look again. */
export function chatRoom(ask: (msg: Record<string, unknown>) => Promise<Record<string, unknown>>, resume: () => void) {
  /** Messages that found no room, by receive key, each with its chat. */
  const waiting = new Map<string, string>();
  /** Chats that had no room, left alone until the next look. */
  const full = new Set<string>();
  let look: NodeJS.Timeout | undefined;
  return {
    /** The oldest message of `inbox` to ask about now. One that has left the inbox waits for nothing. */
    next<T extends { recvKey: string }>(inbox: readonly T[], skip: (item: T) => boolean): T | undefined {
      const here = new Set(inbox.map((i) => i.recvKey));
      for (const key of waiting.keys()) if (!here.has(key)) waiting.delete(key);
      return inbox.find((i) => {
        const chat = waiting.get(i.recvKey);
        return !skip(i) && (chat === undefined || !full.has(chat));
      });
    },
    /** Whether Hermes has room for `item` of `inbox` now, and no older message of its chat waits. */
    async has<T extends { recvKey: string }>(item: T, inbox: readonly T[], msg: Record<string, unknown>): Promise<boolean> {
      const { chat, turn, next } = await ask(msg) as { chat: string; turn: boolean; next: boolean };
      const behind = inbox.slice(0, inbox.indexOf(item)).some((i) => waiting.get(i.recvKey) === chat);
      if (!next && !behind && !(turn && waiting.has(item.recvKey))) {
        waiting.delete(item.recvKey);
        return true;
      }
      waiting.set(item.recvKey, chat);
      full.add(chat);
      look ??= setTimeout(() => {
        look = undefined;
        full.clear();
        resume();
      }, LOOK_MS).unref();
      return false;
    },
  };
}
