/**
 * What a prompt says after a turn failed. Jcode keeps a message it took in the session's history, also when the
 * provider then fails every call, so sending the batch again gives the model one more copy per failed turn.
 */
import { fmtDeliveryItem, formatInjection, type InboxItem, type MeshAgent } from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";
import { writeJcodeDiagnostic } from "./startup-diagnostics.js";

/** How a prompt opens this message: at the start of a line, with its sender and its message id. A peer's text
 *  cannot pass for one, because every further line of a body is indented. */
const opening = (item: InboxItem): string => `\n${fmtDeliveryItem({ ...item, text: "", deliveryCount: undefined })}`;

/** After a failed turn, the receive keys of the waiting messages that the session's own history holds; after any
 *  other turn, none. Undefined when the history cannot be read: a message sent then could be a second copy, so
 *  nothing is sent. That is one more failed try, and the next one reads again. */
export async function heldAfterFailure(hostState: HostTurnState, agent: MeshAgent): Promise<ReadonlySet<string> | undefined> {
  const { client, sessionId } = hostState;
  const named = hostState.consecutiveFailures > 0 ? agent.peekInbox("automatic").filter((item) => item.id) : [];
  if (!named.length || !client || !sessionId) return new Set();
  try {
    const said = (await client.getHistory(sessionId)).filter((m) => m.role === "user" && typeof m.content === "string").map((m) => `\n${m.content}`);
    return new Set(named.filter((item) => said.some((text) => text.includes(opening(item)))).map((item) => item.recvKey));
  } catch (error) {
    hostState.consecutiveFailures++;
    writeJcodeDiagnostic(`[cotal-jcode] could not read the session's history after a failed turn, so nothing is sent (${hostState.consecutiveFailures} tries failed in a row): ${(error as Error).message}\n`);
    return undefined;
  }
}

/** The inbox part of a prompt: the messages, or after a failed turn only those the session does not hold yet,
 *  with the word to go on. */
export function formatUnheld(items: InboxItem[], held: ReadonlySet<string>): string | undefined {
  const fresh = items.filter((item) => !held.has(item.recvKey));
  const kept = items.length - fresh.length;
  const injection = formatInjection(fresh);
  if (!kept) return injection;
  const goOn = "📨 Cotal — your last turn stopped on an error before it was finished. " +
    (kept === 1 ? "The message it was about is already in this conversation, so it is not repeated. " : `The ${kept} messages it was about are already in this conversation, so they are not repeated. `) +
    "Go on where you stopped.";
  return injection ? `${goOn}\n\n${injection}` : goOn;
}
