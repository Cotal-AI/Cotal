/**
 * The owner's own words in a loaded thread's replay (SPEC 13.22 `sent` and `sent-item`, revision 8;
 * plan 5.3). The seat's event channel carries no user message for an owner's turn on most harnesses,
 * so a reload shows the agent answering words nobody is seen to send. The seat keeps them for its owner
 * on its endpoint, and the bridge reads them back there:
 *
 * - Only turns and steers the seat started are shown. A turn the seat `published` on its event
 *   channel is already in the replay and is left out.
 * - A word whose item names its `run` (the connector tied it to the run its mapper displays) is
 *   placed just before that run starts in the replay, as a user message, with its full text read
 *   from `sent-item`.
 * - A word with no `run` is not placed by time: `at` is when the seat accepted it, and other runs can
 *   start in between. Those are listed once after the replay, oldest first, by their preview, under a
 *   line that says they could not be placed.
 * - Items the seat dropped are counted in that line.
 * - A seat that keeps no read-back copy (`sent` false) is not asked, and a reply that fails the
 *   list checks is not used.
 */
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { AGENT_CMD_SENT, AGENT_CMD_SENT_ITEM, sentItemDefect, sentListDefect, type SentItem, type SentItemOutput, type SentOutput } from "@cotal-ai/core";
import type { Mesh, SeatFrame, SeatRef } from "@cotal-ai/workspace/owner-session";
import { awaitYoungServed } from "./seat-card.js";

/** One thing the owner said to the seat that the replay should show. */
export interface OwnerWord {
  readonly id: string;
  /** The words, whole when read from `sent-item`, else the list's preview. */
  readonly text: string;
  readonly run?: { readonly threadId: string; readonly runId: string };
  /** When the seat accepted them. */
  readonly at: string;
  readonly images?: number;
  readonly cut?: boolean;
}

/** What `sent` gave a load: the words to show and how many items the seat dropped. */
export interface OwnerWords {
  readonly words: readonly OwnerWord[];
  readonly dropped: number;
}

type Spoken = Extract<SentItem, { kind: "turn" | "steer" }>;
const spoken = (it: SentItem): it is Spoken => (it.kind === "turn" && it.published !== true) || it.kind === "steer";

/** Read what the owner said to `seat` that its replay should show, or undefined when the seat keeps no
 *  read-back copy or the read failed (`log` hears why). */
export async function readOwnerWords(m: Mesh, seat: SeatRef, log: (line: string) => void): Promise<OwnerWords | undefined> {
  if ((await awaitYoungServed(m, seat))?.sent !== true) return undefined;
  let out: SentOutput;
  try {
    out = (await m.agentCall(seat, AGENT_CMD_SENT, {})) as SentOutput;
  } catch (e) {
    log(`${seat.name}'s sent list not read: ${(e as Error).message}`);
    return undefined;
  }
  const defect = sentListDefect(out);
  if (defect) {
    log(`${seat.name}'s sent list not used: ${defect}`);
    return undefined;
  }
  const items = out.items.filter((it): it is Spoken => spoken(it) && it.status === "started");
  const words = await Promise.all(items.map(async (it): Promise<OwnerWord> => {
    const preview = "preview" in it && it.preview !== undefined ? it.preview : "";
    const base = { id: it.id, at: it.at, ...(it.kind === "turn" && it.images ? { images: it.images } : {}) };
    if (!it.run) return { ...base, text: preview };
    const run = { threadId: it.run.threadId, runId: it.run.runId };
    const whole = await fullText(m, seat, it.id, preview, log);
    return { ...base, run, ...(whole ?? { text: preview, cut: preview.length > 0 }) };
  }));
  return { words, dropped: out.dropped };
}

/** The item's whole text from `sent-item`, checked against its preview, or undefined when the read
 *  failed or was refused. */
async function fullText(m: Mesh, seat: SeatRef, id: string, preview: string, log: (line: string) => void): Promise<{ text: string; cut?: boolean } | undefined> {
  try {
    const out = (await m.agentCall(seat, AGENT_CMD_SENT_ITEM, { id })) as SentItemOutput;
    const defect = sentItemDefect(out, id, preview);
    if (defect) {
      log(`${seat.name}'s item ${id} not used: ${defect}`);
      return undefined;
    }
    return { text: out.text ?? preview, ...(out.cut?.text ? { cut: true } : {}) };
  } catch (e) {
    log(`${seat.name}'s item ${id} not read: ${(e as Error).message}`);
    return undefined;
  }
}

/** One word as the user message the replay shows. */
function said(w: OwnerWord): SessionUpdate {
  const extra = [w.images ? `[${w.images} image${w.images === 1 ? "" : "s"}, not kept]` : "", w.cut ? "[cut]" : ""].filter(Boolean).join(" ");
  return { sessionUpdate: "user_message_chunk", messageId: `owner-${w.id}`, content: { type: "text", text: extra ? `${w.text}\n\n${extra}` : w.text } };
}

/**
 * The replay of `frames` with the owner's placed words: each before the first frame that starts its
 * run. `map` turns a frame into the updates it shows. Words whose run is not in the replay are
 * returned as unplaced, with the words that never had a run.
 */
export function placeWords(frames: readonly SeatFrame[], words: readonly OwnerWord[], map: (frame: SeatFrame) => SessionUpdate[]): { updates: SessionUpdate[]; unplaced: OwnerWord[] } {
  const byRun = new Map<string, OwnerWord[]>();
  for (const w of words) if (w.run) byRun.set(`${w.run.threadId}\n${w.run.runId}`, [...(byRun.get(`${w.run.threadId}\n${w.run.runId}`) ?? []), w]);
  const updates: SessionUpdate[] = [];
  for (const frame of frames) {
    const starts = frame.events.some((e) => e.type === "RUN_STARTED");
    const key = `${frame.threadId}\n${(frame.events.find((e) => e.type === "RUN_STARTED") as { runId?: unknown } | undefined)?.runId ?? frame.runId}`;
    const here = starts ? byRun.get(key) : undefined;
    if (here) {
      updates.push(...here.map(said));
      byRun.delete(key);
    }
    updates.push(...map(frame));
  }
  const placedLeft = new Set([...byRun.values()].flat());
  return { updates, unplaced: words.filter((w) => !w.run || placedLeft.has(w)) };
}

/** The line after the replay for the words it could not place, and the items the seat dropped, or
 *  undefined when there are none. */
export function unplacedNote(seatName: string, unplaced: readonly OwnerWord[], dropped: number): string | undefined {
  if (unplaced.length === 0 && dropped === 0) return undefined;
  const lines: string[] = [];
  if (unplaced.length) {
    lines.push(`You sent ${seatName} this as well, but this transcript cannot show where:`);
    for (const w of unplaced) lines.push(`- ${w.at}: ${w.text.replace(/\s+/g, " ").trim()}${w.images ? ` [${w.images} image${w.images === 1 ? "" : "s"}]` : ""}`);
  }
  if (dropped) lines.push(`${seatName} no longer keeps ${dropped} earlier item${dropped === 1 ? "" : "s"} you sent.`);
  return `\n\n${lines.join("\n")}\n\n`;
}
