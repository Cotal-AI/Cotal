/**
 * Frames from a seat's event channel and its payload rail (SPEC 13.19), decoded, paired and kept in
 * order.
 *
 * Only the agent publishes on its own event channel and payload rail, so a frame from any other
 * sender is none. A payload frame keeps its event frame's epoch and sequence and is published before
 * it, so either may arrive first: a payload frame is placed right before the event frame it belongs
 * to. `seq` is the writer's frame counter within one epoch, which is what lets a reader see a gap.
 */
import { AGUI_FRAME_KIND, eventChannelPrincipal } from "@cotal-ai/core/agent-contract";

/** One AG-UI event as the reader passes it on. Only `type` is read here. */
export interface AguiEventLike {
  readonly type: string;
  readonly [key: string]: unknown;
}

export type FramePlane = "events" | "payloads";

/** One decoded frame, with the identity a reader orders and pairs by. */
export interface SessionFrame {
  readonly plane: FramePlane;
  /** The principal whose event channel carried the frame. */
  readonly owner: string;
  readonly actor: string;
  readonly threadId: string;
  readonly runId: string;
  readonly epoch: string;
  readonly seq: number;
  readonly events: readonly AguiEventLike[];
  /** When the frame was published, epoch ms. */
  readonly ts: number;
}

/** The fields of a Cotal message the decoder reads. */
export interface FrameMessage {
  readonly channel?: string;
  readonly from?: { readonly id?: string };
  readonly parts?: unknown;
  readonly ts: number;
}

/** A gap in one epoch's frames: the sequences from `from` to `to` were not seen. */
export interface FrameGap {
  readonly epoch: string;
  readonly from: number;
  readonly to: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** The frame a message carries, or undefined when it carries none or was not sent by the agent whose
 *  event channel it names. A payload frame's envelope names the event channel it belongs to. */
export function decodeFrame(msg: FrameMessage, plane: FramePlane = "events"): SessionFrame | undefined {
  const seat = msg.channel === undefined ? null : eventChannelPrincipal(msg.channel);
  if (!seat || msg.from?.id !== `${seat.owner}.${seat.actor}`) return undefined;
  const part = Array.isArray(msg.parts) ? (msg.parts as unknown[]).find((p) => isRecord(p) && p.kind === AGUI_FRAME_KIND) : undefined;
  if (!isRecord(part) || typeof part.runId !== "string" || typeof part.threadId !== "string" || !Number.isSafeInteger(part.seq) || !Array.isArray(part.events)) return undefined;
  return {
    plane,
    owner: seat.owner,
    actor: seat.actor,
    threadId: part.threadId,
    runId: part.runId,
    epoch: typeof part.epoch === "string" ? part.epoch : "",
    seq: part.seq as number,
    events: (part.events as unknown[]).filter((e): e is AguiEventLike => isRecord(e) && typeof e.type === "string"),
    ts: msg.ts,
  };
}

const frameKey = (f: SessionFrame): string => `${f.plane}:${f.epoch}:${f.seq}`;
const slotKey = (f: SessionFrame): string => `${f.epoch}:${f.seq}`;

/**
 * One seat's frames in transcript order, from retained history and the live rails together. A frame
 * seen twice (same plane, epoch and sequence) is kept once, so a history read and a live tap can
 * overlap. Event frames are ordered by epoch, in the order epochs were first seen, then by sequence;
 * each payload frame sits right before the event frame with its epoch and sequence, and one whose
 * event frame has not arrived waits for it.
 */
export class FrameLog {
  private readonly seen = new Set<string>();
  private readonly epochs: string[] = [];
  private readonly events = new Map<string, SessionFrame[]>();
  private readonly payloads = new Map<string, SessionFrame[]>();

  /** Add a frame. False when it was already in the log. */
  add(frame: SessionFrame): boolean {
    const key = frameKey(frame);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (frame.plane === "payloads") {
      this.payloads.set(slotKey(frame), [...(this.payloads.get(slotKey(frame)) ?? []), frame]);
      return true;
    }
    if (!this.events.has(frame.epoch)) {
      this.epochs.push(frame.epoch);
      this.events.set(frame.epoch, []);
    }
    const list = this.events.get(frame.epoch)!;
    let at = list.length;
    while (at > 0 && list[at - 1]!.seq > frame.seq) at--;
    list.splice(at, 0, frame);
    return true;
  }

  /** Add many frames, and say how many were new. */
  addAll(frames: Iterable<SessionFrame>): number {
    let added = 0;
    for (const f of frames) if (this.add(f)) added++;
    return added;
  }

  /** The frames in transcript order, each payload frame right before its event frame. Payload
   *  frames whose event frame has not arrived are left out until it does. */
  frames(): SessionFrame[] {
    const out: SessionFrame[] = [];
    for (const epoch of this.epochs)
      for (const f of this.events.get(epoch)!) out.push(...(this.payloads.get(slotKey(f)) ?? []), f);
    return out;
  }

  /** The gaps in each epoch's event frames, from the lowest sequence seen to the highest. */
  gaps(): FrameGap[] {
    const out: FrameGap[] = [];
    for (const epoch of this.epochs) {
      const list = this.events.get(epoch)!;
      for (let i = 1; i < list.length; i++)
        if (list[i]!.seq > list[i - 1]!.seq + 1) out.push({ epoch, from: list[i - 1]!.seq + 1, to: list[i]!.seq - 1 });
    }
    return out;
  }
}

/** The retained frames of both rails as one transcript, and why the payload rail was not read when
 *  it was not. A failed payload read never discards the event transcript: its tool calls then show
 *  by name and status only. A failed event read is the session's own failure. */
export function joinHistory(events: { frames: readonly SessionFrame[] } | { error: string }, payloads: { frames: readonly SessionFrame[] } | { error: string }): { frames: SessionFrame[]; payloadsUnread?: string } {
  if ("error" in events) throw new Error(events.error);
  const log = new FrameLog();
  log.addAll(events.frames);
  if ("error" in payloads) return { frames: log.frames(), payloadsUnread: payloads.error };
  log.addAll(payloads.frames);
  return { frames: log.frames() };
}
