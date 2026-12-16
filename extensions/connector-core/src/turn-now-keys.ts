/**
 * The bounds, shapes and keys of `turn-now` (SPEC 13.22): a new or existing turn
 * ahead of everything queued, with the running turn stopped in the same step. The command lane serves
 * the command; this module holds what it answers and the key table that makes a repeated or
 * duplicated request answer its first answer and queue nothing twice.
 *
 * A key binds when its item is queued or promoted, and keeps that first answer. A second delivery of one
 * request, the same envelope id, answers what the first answered, whatever key it names. A key or an
 * envelope is held until 60 s after the later of its request's deadline and the stop's answer, and
 * the table holds at most 256 records. The steer lane keeps its own keys: a `steer` and a `turn-now`
 * under one key do not refuse each other.
 */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { AGENT_TURN_NOW_KEY_CONFLICT_DETAIL, EpEnvelopeError, type TurnImage, type TurnNowInput, type TurnNowOutput } from "@cotal-ai/core";

/** How long the agent waits for the harness to answer the stop before it replies `unknown`. */
export const TURN_NOW_STOP_MS = 10_000;
/** The caller's budget `turn-now` needs at admission: the stop's bound plus one second for the reply. */
export const TURN_NOW_MIN_BUDGET_MS = 11_000;
/** The deadline a request that names none is read as. */
export const TURN_NOW_DEFAULT_DEADLINE_MS = 30_000;
/** How long a settled key or envelope stays held after the later of its deadline and the stop's answer. */
export const TURN_NOW_KEY_TAIL_MS = 60_000;
/** How many keys and envelopes the agent holds at once. */
export const TURN_NOW_RECORDS_MAX = 256;
/** What happened to the running turn. */
type TurnNowStopped = TurnNowOutput["stopped"];

/** When the request's deadline falls on the monotonic clock. Refuses `unavailable`, `not-executed`,
 *  when under {@link TURN_NOW_MIN_BUDGET_MS} of it is left. A request that names no deadline is read
 *  as {@link TURN_NOW_DEFAULT_DEADLINE_MS}. Time is counted in whole milliseconds, as deadlines are. */
function turnNowDeadline(deadlineMs: number | undefined, receivedAt: number, now = performance.now()): number {
  const budget = deadlineMs ?? TURN_NOW_DEFAULT_DEADLINE_MS;
  if (budget - Math.floor(now - receivedAt) < TURN_NOW_MIN_BUDGET_MS)
    throw new EpEnvelopeError("unavailable", "too little of the request's time is left to stop the running turn and answer", undefined, "not-executed");
  return receivedAt + budget;
}

/** Ask the harness to stop and read its answer within {@link TURN_NOW_STOP_MS}: a refusal
 *  `isRefusal` recognises is `refused`, any other failure or no answer in time is `unknown`. */
function askStop(stop: () => Promise<"interrupted" | "idle">, isRefusal: (e: unknown) => boolean, settle: (stopped: TurnNowStopped) => void): void {
  const timer = setTimeout(() => settle("unknown"), TURN_NOW_STOP_MS);
  let asked: Promise<"interrupted" | "idle">;
  try { asked = Promise.resolve(stop()); } catch (e) { asked = Promise.reject(e); }
  void asked.then((s): TurnNowStopped => (s === "idle" ? "idle" : "interrupted"), (e): TurnNowStopped => (isRefusal(e) ? "refused" : "unknown"))
    .then((s) => { clearTimeout(timer); settle(s); });
}

interface Held {
  readonly answer: Promise<TurnNowOutput>;
  readonly id: string;
  readonly fingerprint: string;
  heldUntil: number;
  settledAt?: number;
}

function fingerprint(input: TurnNowInput): string {
  if (input.id !== undefined) return `id:${input.id}`;
  return createHash("sha256").update(JSON.stringify([input.text, (input.images ?? []).map((i) => [i.mimeType, i.data])]), "utf8").digest("hex");
}

/** The key table of one command lane. */
class TurnNowKeys {
  private readonly keys = new Map<string, Held>();
  private readonly envelopes = new Map<string, Held>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** The first answer a repeat gets: by its envelope, then by its key. Throws `bad-request` with one
   *  conflict detail when the key names another input. Undefined when neither is held. */
  repeat(envelopeId: string, key: string, input: string, deadlineAt: number): Promise<TurnNowOutput> | undefined {
    this.expire();
    const byEnvelope = this.envelopes.get(envelopeId);
    if (byEnvelope) {
      byEnvelope.heldUntil = Math.max(byEnvelope.heldUntil, deadlineAt);
      return byEnvelope.answer;
    }
    const held = this.keys.get(key);
    if (!held) return undefined;
    if (held.fingerprint !== input)
      throw new EpEnvelopeError("bad-request", "this key already names another turn-now input; make a new key for every turn-now",
        [{ kind: AGENT_TURN_NOW_KEY_CONFLICT_DETAIL, heldId: held.id }], "not-executed");
    held.heldUntil = Math.max(held.heldUntil, deadlineAt);
    if (!this.full()) this.envelopes.set(envelopeId, held);
    return held.answer;
  }

  /** Whether the requested key and envelope records would exceed the bound. */
  full(needed = 1): boolean {
    this.expire();
    return this.size() + needed > TURN_NOW_RECORDS_MAX;
  }

  /** Bind `key` and `envelopeId` to the queued item and its answer. */
  bind(envelopeId: string, key: string, input: string, id: string, answer: Promise<TurnNowOutput>, deadlineAt: number): void {
    const held: Held = { answer, id, fingerprint: input, heldUntil: deadlineAt };
    void answer.finally(() => { held.settledAt = this.now(); }).catch(() => {});
    this.keys.set(key, held);
    this.envelopes.set(envelopeId, held);
  }

  private size(): number {
    return this.keys.size + this.envelopes.size;
  }

  private expire(): void {
    const now = this.now();
    for (const table of [this.keys, this.envelopes])
      for (const [k, h] of table)
        if (h.settledAt !== undefined && Math.max(h.heldUntil, h.settledAt) + TURN_NOW_KEY_TAIL_MS <= now) table.delete(k);
  }
}

/** What the command lane gives `turn-now`. */
export interface TurnNowLane {
  /** The connector's handle of the running turn, undefined when none runs. */
  running(): unknown;
  /** Stop that turn only. */
  stop(handle: unknown): Promise<"interrupted" | "idle">;
  /** The harness refused the stop and nothing changed. */
  isRefusal(e: unknown): boolean;
  /** Queue the words ahead of everything but earlier `turn-now` items, and answer their id. */
  enqueue(text: string, images: TurnImage[]): string;
  /** Move an existing queued turn into the same priority order, or refuse with its state. */
  promote(id: string): void;
  /** Where the item stands now, and how many `turn-now` items start before it while it is queued. */
  place(id: string): { where: TurnNowOutput["where"]; ahead: number };
  /** The admission and any stop are settled, so the connector may take the next item. */
  answered(): void;
}

/** One request, after the lane's own checks. */
export interface TurnNowRequest {
  envelopeId: string;
  input: TurnNowInput;
  deadlineMs: number | undefined;
  receivedAt: number;
}

/** The step `turn-now` takes, and the stops in flight that hold every take. */
export class TurnNowStep {
  private readonly keys = new TurnNowKeys();
  private readonly stops = new Set<Promise<TurnNowStopped>>();

  constructor(private readonly lane: TurnNowLane) {}

  /** Settles when every stop in flight has answered; undefined when none is. */
  stopping(): Promise<void> | undefined {
    return this.stops.size ? Promise.all(this.stops).then(() => {}) : undefined;
  }

  take(req: TurnNowRequest): Promise<TurnNowOutput> {
    const deadlineAt = turnNowDeadline(req.deadlineMs, req.receivedAt);
    const { input, envelopeId } = req;
    const requestFingerprint = fingerprint(input);
    const again = this.keys.repeat(envelopeId, input.key, requestFingerprint, deadlineAt);
    if (again) return again;
    if (this.keys.full(2))
      throw new EpEnvelopeError("resource-exhausted", "this agent holds too many turn-now keys now; try again shortly", undefined, "not-executed");
    // One step, with no await: the running turn's handle, the front of the queue, and the stop.
    const handle = this.lane.running();
    let id: string;
    if (input.id === undefined) id = this.lane.enqueue(input.text, input.images ?? []);
    else {
      id = input.id;
      this.lane.promote(id);
    }
    let settle!: (stopped: TurnNowStopped) => void;
    const stop = handle === undefined ? Promise.resolve<TurnNowStopped>("idle")
      : new Promise<TurnNowStopped>((resolve) => { settle = resolve; });
    if (handle !== undefined) {
      this.stops.add(stop);
      void stop.then(() => { this.stops.delete(stop); this.lane.answered(); });
    }
    const answer = stop.then((stopped): TurnNowOutput => {
      const { where, ahead } = this.lane.place(id);
      // A stop that did not take leaves the running turn ahead of the words.
      const behind = ahead + (stopped === "refused" || stopped === "unknown" ? 1 : 0);
      return { id, stopped, where, ...(where === "queued" ? { ahead: behind } : {}), as: "user" };
    });
    this.keys.bind(envelopeId, input.key, requestFingerprint, id, answer, deadlineAt);
    // Both the stop gate and the replay record must exist before calling back into the connector.
    if (handle === undefined) this.lane.answered();
    else askStop(() => this.lane.stop(handle), (e) => this.lane.isRefusal(e), settle);
    return answer;
  }
}
