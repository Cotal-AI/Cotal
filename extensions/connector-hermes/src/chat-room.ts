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
  /** Chats without room at this look. */
  const full = new Set<string>();
  let look: NodeJS.Timeout | undefined;
  return {
    /** Whether to ask about message `key` at this look. */
    open: (key: string): boolean => !full.has(waiting.get(key) ?? ""),
    /** Whether Hermes has room for message `key` now. The caller asks about the oldest open message first. */
    async has(key: string, msg: Record<string, unknown>): Promise<boolean> {
      const { chat, turn, next } = await ask(msg) as { chat: string; turn: boolean; next: boolean };
      if (!next && !full.has(chat) && !(turn && waiting.has(key))) {
        waiting.delete(key);
        return true;
      }
      waiting.set(key, chat);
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
