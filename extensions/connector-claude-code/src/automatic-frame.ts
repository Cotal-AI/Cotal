import { formatInjection, READ_TAKE_ROUNDS, type InboxItem, type MeshAgent } from "@cotal-ai/connector-core";
import { stalledInboxContext } from "./inbound-health.js";

// Leave room below Claude Code's 10,000-character cap for host framing.
export const HOOK_CONTEXT_CHARS = 9_000;
const WAITING_NOTE_RESERVE = 160;
const REPEAT_NOTE = "(A previous delivery of one or more of these was not confirmed, so they may be a repeat.)";

export const isDirected = (item: InboxItem): boolean => item.kind !== "channel" || item.mentionsMe;

async function chooseItems(agent: MeshAgent, available: (item: InboxItem) => boolean, budget: number): Promise<InboxItem[]> {
  const fitting = (pending: readonly InboxItem[]): InboxItem[] => {
    const items: InboxItem[] = [];
    for (const item of pending) {
      if (!available(item)) continue;
      const candidate = formatInjection([...items, item]);
      if (candidate && candidate.length <= budget) items.push(item);
    }
    return items;
  };
  // A refused take leaves room another message can use. An undecided take ends the choosing.
  let items: InboxItem[] = [];
  for (let round = 0; round < READ_TAKE_ROUNDS; round++) {
    let chosen: InboxItem[] = [];
    items = await agent.takeChosen("automatic", (pending) => (chosen = fitting(pending)));
    const shown = new Set(items.map((i) => i.recvKey));
    const missed = chosen.filter((i) => !shown.has(i.recvKey));
    if (!missed.length) break;
    const open = new Set(agent.inboxPreview("automatic").map((i) => i.recvKey));
    if (missed.some((i) => open.has(i.recvKey))) break;
  }
  return items;
}

/** Choose and protect a bounded batch, or supply an advisory notice with no held IDs. */
export async function prepareAutomaticFrame(
  agent: MeshAgent, reserved: number, toolBatch: boolean, unconfirmed: ReadonlySet<string>,
): Promise<{ text: string | undefined; items: InboxItem[]; ids: string[] }> {
  // A tool batch can overlap its opening prompt. Leave bodies already in a handoff to their own receipt.
  const available = (item: InboxItem): boolean => !toolBatch || (isDirected(item) && !agent.isInFlight(item.recvKey));
  const budget = HOOK_CONTEXT_CHARS - reserved - WAITING_NOTE_RESERVE - REPEAT_NOTE.length - 1;
  let items = await chooseItems(agent, available, budget);
  const pending = agent.inboxCount("automatic");
  let eligible = pending;
  if (toolBatch) {
    // While a take was pending, another frame may have protected or committed some of its items.
    const keys = new Set(agent.inboxPending("automatic").filter(available).map((item) => item.recvKey));
    items = items.filter((item) => keys.has(item.recvKey));
    eligible = keys.size;
  }
  const remaining = eligible - items.length;
  const stalled = items.length < pending ? stalledInboxContext(agent, items.length) : undefined;
  const note = stalled ?? (remaining > 0
    ? `${remaining} Cotal message${remaining === 1 ? " is" : "s are"} still waiting. Read with cotal_inbox; messages too large for a hook remain there.`
    : undefined);
  const noticeOnly = (text: string | undefined) => ({
    text: text !== undefined && text.length <= HOOK_CONTEXT_CHARS - reserved ? text : undefined, items: [], ids: [],
  });
  const body = formatInjection(items);
  if (!body) return noticeOnly(note);
  const ids = items.map((item) => item.recvKey);
  // Never send an unprotected batch: the overflow valve could acknowledge an item mid-handoff.
  if (!agent.holdInFlight(ids)) return noticeOnly(stalledInboxContext(agent));
  const text = ids.some((id) => unconfirmed.has(id)) ? `${REPEAT_NOTE}\n${body}` : body;
  return { text: note ? `${text}\n${note}` : text, items, ids };
}
