/**
 * What a prompt says about a message whose turn failed. A host that keeps a message it took in the conversation holds
 * it also when the model then fails, so sending it again gives the model one more copy per failed turn.
 */
import type { InboxItem } from "./agent.js";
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
