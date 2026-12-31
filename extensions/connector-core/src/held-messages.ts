/**
 * What a prompt says about a message whose turn failed. A host that keeps a message it took in the conversation holds
 * it also when the model then fails, so sending it again gives the model one more copy per failed turn.
 */
import type { InboxItem, MeshAgent } from "./agent.js";
import { formatInjection } from "./control.js";
import { fmtDeliveryItem } from "./framing.js";

/** How a prompt opens this message: at the start of a line, with its sender and its message id. A peer's text
 *  cannot pass for one, because every further line of a body is indented. */
const opening = (item: InboxItem): string => `\n${fmtDeliveryItem({ ...item, text: "", deliveryCount: undefined })}`;

/** The receive keys of those `items` that one of the conversation's user turns holds. `said` is the text of those
 *  turns. A message without an id cannot be found there, so it is never among them. */
export function heldAmong(items: readonly InboxItem[], said: readonly string[]): Set<string> {
  const turns = said.map((text) => `\n${text}`);
  return new Set(items.filter((item) => item.id && turns.some((text) => text.includes(opening(item)))).map((item) => item.recvKey));
}

/** What a prompt may show, and the receive keys of those messages that the conversation holds already. */
export interface Showable {
  items: InboxItem[];
  held: ReadonlySet<string>;
}

/**
 * The waiting messages the next prompt may show, their role requests taken. `given` says that a message went into a
 * turn that did not finish, so the conversation may hold it, and `read` tells for those. It comes first, because a take
 * ends its sender's chance to cancel (SPEC §8.1): when it throws, or when `closed` says after it that no prompt goes
 * out, nothing is taken, and in the second case the answer is `undefined`. A message whose turn failed during the read
 * waits for the next prompt, since nobody looked for it. When nothing else can be shown no prompt would follow, so
 * then it looks again, unless it is `closed` by now.
 */
export async function takeShowable(agent: Pick<MeshAgent, "inboxPreview" | "takeChosen">, look: {
  wanted?(item: InboxItem): boolean;
  given(item: InboxItem): boolean;
  read(asked: readonly InboxItem[]): Promise<ReadonlySet<string>>;
  closed(): boolean;
}): Promise<Showable | undefined> {
  const wanted = (item: InboxItem): boolean => look.wanted?.(item) ?? true;
  // One without an id cannot be found in a conversation, so nobody looks for it.
  const unknown = (item: InboxItem): boolean => item.id !== "" && look.given(item);
  for (;;) {
    const asked = agent.inboxPreview("automatic").filter((item) => wanted(item) && unknown(item));
    const read = asked.length > 0 ? await look.read(asked) : new Set<string>();
    if (look.closed()) return undefined;
    const known = new Set(asked.map((item) => item.recvKey));
    const showable = (item: InboxItem): boolean => wanted(item) && (known.has(item.recvKey) || !unknown(item));
    let offered = new Set<string>();
    const taken = await agent.takeChosen("automatic", (preview) => {
      const chosen = preview.filter(showable);
      offered = new Set(chosen.map((item) => item.recvKey));
      return chosen;
    });
    const items = taken.filter(showable);
    // One that was offered and did not come out is left to its take or to its next delivery.
    const missed = (item: InboxItem): boolean => wanted(item) && !(offered.has(item.recvKey) && showable(item));
    if (items.length > 0 || !agent.inboxPreview("automatic").some(missed)) {
      return { items, held: new Set(items.map((item) => item.recvKey).filter((key) => read.has(key))) };
    }
    if (look.closed()) return undefined;
  }
}

/** The word to go on, for a prompt that follows a failed turn about `kept` messages the conversation holds. */
export const goOnNote = (kept: number): string =>
  "📨 Cotal — an earlier turn stopped on an error before it was finished. " +
  (kept === 1 ? "The message it was about is already in this conversation, so it is not repeated. " : `The ${kept} messages it was about are already in this conversation, so they are not repeated. `) +
  "Go on where it stopped.";

/** The inbox part of a prompt: the messages the conversation does not hold yet, and for those it does the word to go on. */
export function formatUnheld(items: InboxItem[], held: ReadonlySet<string>): string | undefined {
  const fresh = items.filter((item) => !held.has(item.recvKey));
  const kept = items.length - fresh.length;
  const injection = formatInjection(fresh);
  if (!kept) return injection;
  return injection ? `${goOnNote(kept)}\n\n${injection}` : goOnNote(kept);
}
