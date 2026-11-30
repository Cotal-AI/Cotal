/**
 * Frames from a seat's event channel and its payload rail (SPEC 13.19), decoded, paired and kept in
 * order.
 *
 * Only the agent publishes on its own event channel and payload rail, so a frame from any other
 * sender is none. A payload frame keeps its event frame's epoch and sequence and is published before
 * it, so either may arrive first: a payload frame is placed right before the event frame it belongs
 * to. `seq` is the writer's frame counter within one epoch, which is what lets a reader see a gap.
 */
import { AGUI_EVENT_TYPE, AGUI_FRAME_KIND, eventChannelPrincipal } from "@cotal-ai/core/agent-contract";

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

/** The seat a reader follows: the principal whose event channel and payload rail it reads. */
export interface SeatId {
  readonly owner: string;
  readonly actor: string;
}

/** The fields of a Cotal message the decoder reads. */
export interface FrameMessage {
  readonly channel?: string;
  readonly from?: { readonly id?: string };
  readonly parts?: unknown;
  readonly ts: number;
}

/** A gap in one epoch's frames: the sequences from `from` to `to` were not seen. A gap from 1 is a
 *  missing head: the epoch's first frames are not in the log, as when the space's history was cut. */
export interface FrameGap {
  readonly epoch: string;
  readonly from: number;
  readonly to: number;
}

/** The first `seq` a writer publishes in an epoch (connector-core's WAL frontier starts at 0 and
 *  publishes its successor). */
export const FIRST_FRAME_SEQ = 1;

/** At most this many event frames stay in one log, oldest dropped first. Twice the 1000 frames a host
 *  reads from history, so a session keeps all of its history and a long live tail. */
export const FRAME_LOG_MAX = 2000;
/** At most this many payload frames wait for an event frame, oldest dropped first. */
export const PAYLOADS_WAITING_MAX = 256;
/** At most this many trimmed epochs are remembered, so a frame read again from history below what was
 *  trimmed is not taken back. */
const TRIMMED_EPOCHS_MAX = 64;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const filled = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The event types the payload rail carries, and the only ones the event channel withholds. */
const PAYLOAD_EVENT_TYPES: ReadonlySet<string> = new Set([AGUI_EVENT_TYPE.TOOL_CALL_ARGS, AGUI_EVENT_TYPE.TOOL_CALL_RESULT]);

/** The sender a delivery subject names, when it is the subject a frame of `plane` rides: the
 *  sender's chat subject for an event frame (`cotal.<space>.chat.<owner>.<actor>.<channel...>`, with
 *  the channel it names) and its payload rail for a payload frame (`cotal.<space>.evp.<owner>.<actor>`).
 *  The broker polices these sender slots (SPEC 5), so they, and not the body, say who published. */
function subjectSender(subject: string, plane: FramePlane): { sender: string; channel?: string } | undefined {
  const t = subject.split(".");
  if (t[0] !== "cotal" || t.some((s) => s.length === 0)) return undefined;
  if (plane === "payloads") return t.length === 5 && t[2] === "evp" ? { sender: `${t[3]}.${t[4]}` } : undefined;
  return t.length >= 6 && t[2] === "chat" ? { sender: `${t[3]}.${t[4]}`, channel: t.slice(5).join(".") } : undefined;
}

/** The frame a message carries, or undefined when it carries none or was not sent by the agent whose
 *  event channel it names. A payload frame's envelope names the event channel it belongs to.
 *
 *  `subject` is the subject the message was delivered on. With it, the frame is read only when that
 *  subject's sender is the agent and, for an event frame, its channel is the agent's event channel:
 *  the body's `from.id` alone is what any publisher writes. A host may leave it out only for a message
 *  its client already checked against its subject, as core's tap and history reads do.
 *
 *  A frame the agent's emitter could not have written is none too: thread, run and epoch are
 *  non-empty strings and `seq` is a non-negative integer. Without an epoch, frames of different
 *  threads would share one and collide on `seq`.
 *
 *  Each rail carries its own events (SPEC 13.19): the payload rail only `TOOL_CALL_ARGS` and
 *  `TOOL_CALL_RESULT`, and the event channel never those two. An event on the wrong rail is dropped;
 *  the frame keeps its place in the sequence. */
export function decodeFrame(msg: FrameMessage, plane: FramePlane = "events", subject?: string): SessionFrame | undefined {
  const seat = msg.channel === undefined ? null : eventChannelPrincipal(msg.channel);
  if (!seat || msg.from?.id !== `${seat.owner}.${seat.actor}`) return undefined;
  if (subject !== undefined) {
    const by = subjectSender(subject, plane);
    if (!by || by.sender !== msg.from.id || (by.channel !== undefined && by.channel !== msg.channel)) return undefined;
  }
  const part = Array.isArray(msg.parts) ? (msg.parts as unknown[]).find((p) => isRecord(p) && p.kind === AGUI_FRAME_KIND) : undefined;
  if (!isRecord(part) || !filled(part.runId) || !filled(part.threadId) || !filled(part.epoch) || !Number.isSafeInteger(part.seq) || (part.seq as number) < 0 || !Array.isArray(part.events)) return undefined;
  return {
    plane,
    owner: seat.owner,
    actor: seat.actor,
    threadId: part.threadId,
    runId: part.runId,
    epoch: part.epoch,
    seq: part.seq as number,
    events: (part.events as unknown[]).filter((e): e is AguiEventLike => isRecord(e) && typeof e.type === "string" && PAYLOAD_EVENT_TYPES.has(e.type) === (plane === "payloads")),
    ts: msg.ts,
  };
}

const frameKey = (f: SessionFrame): string => `${f.plane}:${f.epoch}:${f.seq}`;
const slotKey = (f: SessionFrame): string => `${f.epoch}:${f.seq}`;

/** Whether payload frame `p` agrees with the event frame `e` at its slot: the same thread and run. */
export function companionOf(p: { readonly threadId: string; readonly runId: string }, e: { readonly threadId: string; readonly runId: string }): boolean {
  return p.threadId === e.threadId && p.runId === e.runId;
}

/**
 * One seat's frames in transcript order, from retained history and the live rails together. A frame
 * seen twice (same plane, epoch and sequence) is kept once, so a history read and a live tap can
 * overlap. Event frames are ordered by epoch, then by sequence. Epochs are ordered as retained history
 * lists them, and an epoch history has not shown follows them in the order it was first seen: a
 * writer that abandoned an epoch writes the next one after it, so history's order is the writer's,
 * while live arrival can show a new epoch before the history read returns. Each payload frame sits
 * right before the event frame with its epoch and sequence, and one whose event frame has not arrived
 * waits for it and is counted.
 *
 * The keys are one writer's epoch and sequence, so the log holds one seat's frames: a frame of any
 * other seat is refused and counted, never merged into this transcript.
 *
 * The log is bounded: past `max` event frames the oldest are dropped with their payload frames and
 * counted in `trimmed`, the epoch's head then shows as a gap, and a frame at or below what was
 * dropped is not taken back. `frames()` and `gaps()` are computed once per change.
 */
export class FrameLog {
  private readonly seen = new Set<string>();
  private readonly epochs: string[] = [];
  private readonly events = new Map<string, SessionFrame[]>();
  private readonly payloads = new Map<string, SessionFrame[]>();
  /** The slots (`epoch:seq`) of the event frames held, so a payload frame's pairing is one lookup. */
  private readonly eventSlots = new Set<string>();
  /** Per epoch, the highest `seq` dropped from the front. */
  private readonly floors = new Map<string, number>();
  private refusedCount = 0;
  private trimmedCount = 0;
  private size = 0;
  private version = 0;
  private cache?: { version: number; frames: SessionFrame[]; gaps: FrameGap[]; contradicted: number };
  /** Set while a history read is added, so the bound waits until the epochs are in order. */
  private holdTrim = false;
  private waitingCache?: { version: number; n: number };

  constructor(readonly seat: SeatId, private readonly max = FRAME_LOG_MAX) {}

  /** How many frames of another seat were handed to this log and refused. */
  get refused(): number {
    return this.refusedCount;
  }

  /** How many frames the bound dropped, event and payload frames alike. */
  get trimmed(): number {
    return this.trimmedCount;
  }

  /** Add a frame. False when it was already in the log, was dropped by the bound, or is another seat's. */
  add(frame: SessionFrame): boolean {
    if (frame.owner !== this.seat.owner || frame.actor !== this.seat.actor) {
      this.refusedCount++;
      return false;
    }
    const key = frameKey(frame);
    if (this.seen.has(key) || frame.seq <= (this.floors.get(frame.epoch) ?? -1)) return false;
    this.seen.add(key);
    this.version++;
    if (frame.plane === "payloads") {
      this.payloads.set(slotKey(frame), [...(this.payloads.get(slotKey(frame)) ?? []), frame]);
      this.boundWaiting();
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
    this.eventSlots.add(slotKey(frame));
    this.size++;
    this.trim();
    return this.seen.has(key);
  }

  /** Add many frames, and say how many were new. */
  addAll(frames: Iterable<SessionFrame>): number {
    let added = 0;
    for (const f of frames) if (this.add(f)) added++;
    return added;
  }

  /** Add the frames of a retained history read, oldest first, and take the order of the epochs it
   *  lists as the writer's. An epoch it does not list keeps its side: one the log held before the
   *  read began (`heldBefore`) is older, since a history cut at its front is the only way a held
   *  epoch goes unlisted, and one first seen during the read is newer. So a history that returns only
   *  a suffix of what the log holds never moves an older epoch after a newer one. The bound is applied
   *  once the order is settled, so it drops the oldest frames, not whichever epoch arrived first.
   *  Says how many frames were new. */
  addHistory(frames: readonly SessionFrame[], heldBefore: ReadonlySet<string> = new Set(this.epochs)): number {
    this.holdTrim = true;
    let added: number;
    try {
      added = this.addAll(frames);
    } finally {
      this.holdTrim = false;
    }
    const listed: string[] = [];
    for (const f of frames) if (f.plane === "events" && this.events.has(f.epoch) && !listed.includes(f.epoch)) listed.push(f.epoch);
    const older = this.epochs.filter((e) => !listed.includes(e) && heldBefore.has(e));
    const newer = this.epochs.filter((e) => !listed.includes(e) && !heldBefore.has(e));
    this.epochs.splice(0, this.epochs.length, ...older, ...listed, ...newer);
    this.version++;
    this.trim();
    return added;
  }

  /** The epochs the log holds, in transcript order. */
  epochOrder(): readonly string[] {
    return [...this.epochs];
  }

  /** Drop the oldest event frames past the bound: the first epoch's lowest first, with the payload
   *  frames of their slots. An epoch left empty goes, and its floor is kept. */
  private trim(): void {
    if (this.holdTrim) return;
    while (this.size > this.max && this.epochs.length) {
      const epoch = this.epochs[0]!;
      const list = this.events.get(epoch)!;
      const f = list.shift()!;
      this.size--;
      this.trimmedCount++;
      this.seen.delete(frameKey(f));
      this.eventSlots.delete(slotKey(f));
      this.floors.set(epoch, f.seq);
      for (const p of this.payloads.get(slotKey(f)) ?? []) {
        this.seen.delete(frameKey(p));
        this.trimmedCount++;
      }
      this.payloads.delete(slotKey(f));
      if (!list.length) {
        this.epochs.shift();
        this.events.delete(epoch);
      }
      this.version++;
    }
    while (this.floors.size > TRIMMED_EPOCHS_MAX) this.floors.delete(this.floors.keys().next().value!);
  }

  /** Drop the oldest waiting payload frames past their bound. */
  private boundWaiting(): void {
    let excess = this.waitingPayloads - PAYLOADS_WAITING_MAX;
    for (const [slot, list] of this.payloads) {
      if (excess <= 0) break;
      if (this.eventSlots.has(slot)) continue;
      for (const p of list) this.seen.delete(frameKey(p));
      this.payloads.delete(slot);
      this.trimmedCount += list.length;
      this.version++;
      excess -= list.length;
    }
  }

  /** How many payload frames wait for an event frame the log does not hold. Their tool calls show
   *  by name and status only until it arrives, and it never may: the space may have dropped it. */
  get waitingPayloads(): number {
    if (this.waitingCache?.version === this.version) return this.waitingCache.n;
    let n = 0;
    for (const [slot, list] of this.payloads) if (!this.eventSlots.has(slot)) n += list.length;
    this.waitingCache = { version: this.version, n };
    return n;
  }

  /** The payload frames that wait for an event frame the log does not hold. */
  waiting(): SessionFrame[] {
    const out: SessionFrame[] = [];
    for (const [slot, list] of this.payloads) if (!this.eventSlots.has(slot)) out.push(...list);
    return out;
  }

  /** The frames in transcript order, each payload frame right before its event frame. Payload
   *  frames whose event frame has not arrived are left out until it does. The same array until the
   *  log changes. */
  frames(): SessionFrame[] {
    return this.computed().frames;
  }

  private computed(): { frames: SessionFrame[]; gaps: FrameGap[]; contradicted: number } {
    if (this.cache?.version === this.version) return this.cache;
    const frames: SessionFrame[] = [];
    let contradicted = 0;
    for (const epoch of this.epochs)
      for (const f of this.events.get(epoch)!) {
        // A companion keeps its event frame's thread as well as its epoch and seq (SPEC 13.19): one
        // that names another thread or run is not this frame's, and is not placed in the transcript.
        for (const p of this.payloads.get(slotKey(f)) ?? []) {
          if (companionOf(p, f)) frames.push(p);
          else contradicted++;
        }
        frames.push(f);
      }
    const gaps: FrameGap[] = [];
    for (const epoch of this.epochs) {
      const list = this.events.get(epoch)!;
      if (list.length && list[0]!.seq > FIRST_FRAME_SEQ) gaps.push({ epoch, from: FIRST_FRAME_SEQ, to: list[0]!.seq - 1 });
      for (let i = 1; i < list.length; i++)
        if (list[i]!.seq > list[i - 1]!.seq + 1) gaps.push({ epoch, from: list[i - 1]!.seq + 1, to: list[i]!.seq - 1 });
    }
    this.cache = { version: this.version, frames, gaps, contradicted };
    return this.cache;
  }

  /** How many payload frames share an event frame's epoch and seq but name another thread or run,
   *  and so are left out of the transcript. */
  get contradicted(): number {
    return this.computed().contradicted;
  }

  /** The gaps in each epoch's event frames: a missing head, from the first sequence a writer
   *  publishes to the lowest seen, and every hole up to the highest seen. A missing tail cannot be
   *  told from the log, since nothing says which sequence the writer reached. The same array until
   *  the log changes. */
  gaps(): FrameGap[] {
    return this.computed().gaps;
  }
}

/** The retained frames of both rails of `seat` as one transcript, and why the payload rail was not
 *  read when it was not. A failed payload read never discards the event transcript: its tool calls
 *  then show by name and status only. A failed event read is the session's own failure. Another
 *  seat's frames are left out, and `refused` counts them when there are any. `waiting` holds the
 *  payload frames whose event frame history did not return, which a live tap may still bring. */
export function joinHistory(seat: SeatId, events: { frames: readonly SessionFrame[] } | { error: string }, payloads: { frames: readonly SessionFrame[] } | { error: string }): { frames: SessionFrame[]; waiting: SessionFrame[]; payloadsUnread?: string; refused?: number; contradicted?: number } {
  if ("error" in events) throw new Error(events.error);
  const log = new FrameLog(seat);
  log.addHistory(events.frames);
  if (!("error" in payloads)) log.addAll(payloads.frames);
  return { frames: log.frames(), waiting: log.waiting(), ...("error" in payloads ? { payloadsUnread: payloads.error } : {}), ...(log.refused ? { refused: log.refused } : {}), ...(log.contradicted ? { contradicted: log.contradicted } : {}) };
}
