/**
 * What happens to a message whose turn failed. Jcode keeps a message it took in the session's history, also when
 * the provider then fails every call, so sending the batch again gives the model one more copy per failed turn.
 */
import { fmtDeliveryItem, formatInjection, type InboxItem, type MeshAgent } from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";
import { writeJcodeDiagnostic } from "./startup-diagnostics.js";

/** How a prompt opens this message: at the start of a line, with its sender and its message id. A peer's text
 *  cannot pass for one, because every further line of a body is indented. */
const opening = (item: InboxItem): string => `\n${fmtDeliveryItem({ ...item, text: "", deliveryCount: undefined })}`;

/** The automatic deliveries among `items` the live session has not accepted yet. `surfacedIds` is the accepted ledger,
 *  so subtracting it is what makes "unserved" mean unserved rather than merely queued. */
export function unserved(hostState: Pick<HostTurnState, "surfacedIds" | "reservedIds">, items: readonly InboxItem[]): InboxItem[] {
  const surfaced = new Set(hostState.surfacedIds);
  return items.filter((item) => !surfaced.has(item.recvKey) && !hostState.reservedIds.has(item.recvKey));
}

/** Those a running turn may be handed. A message a failed turn was given waits for the next prompt, which looks into
 *  the session's history first. */
export function steerable(hostState: Pick<HostTurnState, "givenKeys" | "surfacedIds" | "reservedIds">, items: readonly InboxItem[]): InboxItem[] {
  return unserved(hostState, items).filter((item) => !hostState.givenKeys.has(item.recvKey));
}

/** A turn ends without a commit: note the messages the session was given in it. They stay owed, and the session may
 *  hold them, so no path sends one again before {@link heldBySession} has looked. Call it before the turn's ledger
 *  and reservations are cleared. */
export function noteGiven(hostState: Pick<HostTurnState, "givenKeys" | "surfacedIds" | "reservedIds">): void {
  for (const key of [...hostState.surfacedIds, ...hostState.reservedIds]) hostState.givenKeys.add(key);
}

/** The receive keys of the waiting messages that a failed turn was given and the session's own history holds. One it
 *  does not hold is an ordinary message again. Undefined when the history cannot be read: a message sent then could
 *  be a second copy, so nothing is sent. That is one more failed try, and the next one reads again. Takes nothing. */
export async function heldBySession(hostState: HostTurnState, agent: MeshAgent): Promise<ReadonlySet<string> | undefined> {
  const { client, sessionId, givenKeys } = hostState;
  const given = givenKeys.size ? agent.inboxPreview("automatic").filter((item) => givenKeys.has(item.recvKey)) : [];
  if (!given.length || !client || !sessionId) return new Set();
  try {
    const said = (await client.getHistory(sessionId)).filter((m) => m.role === "user" && typeof m.content === "string").map((m) => `\n${m.content}`);
    const held = new Set(given.filter((item) => item.id && said.some((text) => text.includes(opening(item)))).map((item) => item.recvKey));
    for (const { recvKey } of given) if (!held.has(recvKey)) givenKeys.delete(recvKey);
    return held;
  } catch (error) {
    hostState.consecutiveFailures++;
    writeJcodeDiagnostic(`[cotal-jcode] could not read the session's history after a failed turn, so nothing is sent (${hostState.consecutiveFailures} tries failed in a row): ${(error as Error).message}\n`);
    return undefined;
  }
}

/** The inbox part of a prompt: the messages the session does not hold yet, and for those it does the word to go on. */
export function formatUnheld(items: InboxItem[], held: ReadonlySet<string>): string | undefined {
  const fresh = items.filter((item) => !held.has(item.recvKey));
  const kept = items.length - fresh.length;
  const injection = formatInjection(fresh);
  if (!kept) return injection;
  const goOn = "📨 Cotal — an earlier turn stopped on an error before it was finished. " +
    (kept === 1 ? "The message it was about is already in this conversation, so it is not repeated. " : `The ${kept} messages it was about are already in this conversation, so they are not repeated. `) +
    "Go on where it stopped.";
  return injection ? `${goOn}\n\n${injection}` : goOn;
}
