/**
 * What happens to a message whose turn failed. Jcode keeps a message it took in the session's history, also when
 * the provider then fails every call, so sending the batch again gives the model one more copy per failed turn.
 */
import { heldAmong, type InboxItem, type MeshAgent } from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";
import { writeJcodeDiagnostic } from "./startup-diagnostics.js";

/** The automatic deliveries among `items` the live session has not accepted yet. `surfacedIds` is the accepted ledger,
 *  so subtracting it is what makes "unserved" mean unserved rather than merely queued. */
export function unserved(hostState: Pick<HostTurnState, "surfacedIds" | "reservedIds">, items: readonly InboxItem[]): InboxItem[] {
  const surfaced = new Set(hostState.surfacedIds);
  return items.filter((item) => !surfaced.has(item.recvKey) && !hostState.reservedIds.has(item.recvKey));
}

/** Whether a failed turn was given this message, so that the session may hold it. A message without an id cannot be
 *  found in the session's history, so it is an ordinary one. */
const given = (hostState: Pick<HostTurnState, "givenKeys">, item: InboxItem): boolean => Boolean(item.id) && hostState.givenKeys.has(item.recvKey);

/** Those a running turn may be handed. A message a failed turn was given waits for the next prompt, which looks into
 *  the session's history first. */
export function steerable(hostState: Pick<HostTurnState, "givenKeys" | "surfacedIds" | "reservedIds">, items: readonly InboxItem[]): InboxItem[] {
  return unserved(hostState, items).filter((item) => !given(hostState, item));
}

/** Those the prompt being prepared may carry. A message of a failed turn that came back after {@link heldBySession}
 *  looked is not among `held` and was not checked, so it waits for the next prompt. */
export function promptable(hostState: Pick<HostTurnState, "givenKeys" | "reservedIds">, items: readonly InboxItem[], held: ReadonlySet<string>): InboxItem[] {
  return items.filter((item) => !hostState.reservedIds.has(item.recvKey) && (held.has(item.recvKey) || !given(hostState, item)));
}

/** Take what the prompt being prepared may carry. The answer says whether a message waits for another look: one that
 *  came after the choice, or one that a turn of the terminal took in and failed on meanwhile. */
export async function takeForPrompt(hostState: Pick<HostTurnState, "givenKeys" | "reservedIds">, agent: Pick<MeshAgent, "inboxPreview" | "takeChosen">, held: ReadonlySet<string>): Promise<() => boolean> {
  let chosen = new Set<string>();
  await agent.takeChosen("automatic", (preview) => {
    const items = promptable(hostState, preview, held);
    chosen = new Set(items.map((item) => item.recvKey));
    return items;
  });
  return () => agent.inboxPreview("automatic").some((item) => !hostState.reservedIds.has(item.recvKey)
    && (!chosen.has(item.recvKey) || (given(hostState, item) && !held.has(item.recvKey))));
}

/** A turn ends without a commit: note the messages the session was given in it. They stay owed, and the session may
 *  hold them, so no path sends one again before {@link heldBySession} has looked. Call it before the turn's ledger
 *  and reservations are cleared. */
export function noteGiven(hostState: Pick<HostTurnState, "givenKeys" | "surfacedIds" | "reservedIds">): void {
  for (const key of [...hostState.surfacedIds, ...hostState.reservedIds]) hostState.givenKeys.add(key);
}

/** The receive keys of the waiting messages that a failed turn was given and the session's own history holds. One it
 *  does not hold is an ordinary message again. One whose handover is still under way may be written there later, so it
 *  is not asked about yet. Undefined when the history cannot be read: a message sent then could be a second copy, so
 *  nothing is sent. That is one more failed try, and the next one reads again. Takes nothing. */
export async function heldBySession(hostState: HostTurnState, agent: MeshAgent): Promise<ReadonlySet<string> | undefined> {
  const { client, sessionId, givenKeys } = hostState;
  const owed = givenKeys.size ? agent.inboxPreview("automatic").filter((item) => given(hostState, item) && !hostState.reservedIds.has(item.recvKey)) : [];
  if (!owed.length || !client || !sessionId) return new Set();
  try {
    const said = (await client.getHistory(sessionId)).filter((m) => m.role === "user" && typeof m.content === "string").map((m) => m.content);
    const held = heldAmong(owed, said);
    for (const { recvKey } of owed) if (!held.has(recvKey)) givenKeys.delete(recvKey);
    return held;
  } catch (error) {
    hostState.consecutiveFailures++;
    writeJcodeDiagnostic(`[cotal-jcode] could not read the session's history after a failed turn, so nothing is sent (${hostState.consecutiveFailures} tries failed in a row): ${(error as Error).message}\n`);
    return undefined;
  }
}
