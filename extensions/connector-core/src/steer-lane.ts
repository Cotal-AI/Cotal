/**
 * The steer lane: an owner's words handed to the turn the harness is running, with a key the caller
 * makes so that a repeated or duplicated request hands nothing over twice. This module holds the
 * lane's rules and state. It serves no command and declares nothing on the wire: the agent endpoint
 * wires it to the `steer` handler.
 *
 * One lane per runtime, shared by every handler of every attached endpoint. One steer is in flight at
 * a time; another meanwhile is refused at once. A key keeps its first decision. A second delivery of
 * the same request (the same envelope id) gets the first delivery's reply. The connector's
 * `steerTarget` is the only judge of which run is open, and the harness's own expected-turn guard
 * decides a hand-over that races the turn's end. Timers are nominal: whichever callback runs first
 * decides, and the other finds the steer settled.
 */
import { createHash } from "node:crypto";
import { isWellFormedUnicode, type EpErrorCode } from "@cotal-ai/core";

/** How long the lane gives the harness to answer one hand-over. */
export const STEER_HANDOVER_MS = 10_000;
/** The caller's budget a steer needs at admission: the hand-over bound plus one second for the reply. */
export const STEER_MIN_BUDGET_MS = 11_000;
/** How long a settled or refused key stays held after the later of its deadline and its settlement. */
export const STEER_KEY_TAIL_MS = 60_000;
/** How many keys the lane holds at once. */
export const STEER_KEYS_MAX = 256;
/** The longest message the lane puts in a refusal, in UTF-8 bytes. Harness text goes to the log. */
export const STEER_MESSAGE_MAX_BYTES = 512;

/** The detail kind of an answer about the steer a key names. */
export const STEER_STATE_DETAIL = "ai.cotal.agent.steer-state";
/** The detail kind of a refusal whose key already names another steer. */
export const STEER_KEY_CONFLICT_DETAIL = "ai.cotal.agent.steer-key-conflict";

/** A run as the transcript displays it. */
export interface DisplayedRun {
  readonly threadId: string;
  readonly runId: string;
}

/** The state of a steer that reached the harness. */
export type SteerState = "handed-over" | "delivered" | "refused" | "unknown";

/** The harness proved it did not enqueue the words: its expected-turn guard refused them, or it
 *  rejected them before its queue. Thrown by `steerTarget` for a run that is not open, too. */
export class SteerRefused extends Error {
  override readonly name = "SteerRefused";
}

/** What a connector provides to serve `steer`. */
export interface SteerDispatcher<H = unknown> {
  /** Resolve a displayed run to the native turn the connector's map holds for it, or throw
   *  {@link SteerRefused} when the run is not mapped or not the open one. Called once per steer, in
   *  the same step as the hand-over. */
  steerTarget(run: DisplayedRun): H;
  /** Hand the words to that turn with the harness's own expected-turn guard. Resolve only when the
   *  native success signal is emitted after the text is in that turn's queue; throw
   *  {@link SteerRefused} only for a native error emitted when it was not enqueued. Any other error,
   *  or no answer, leaves the outcome unknown. */
  steer(handle: H, words: { id: string; text: string }): Promise<void>;
  /** Why the connector serves no steer now, or undefined while it does. */
  unsupported?(): string | undefined;
}

/** The time the caller gave, as the receiver sees it. */
export interface SteerBudget {
  /** The request's `deadlineMs`. */
  readonly deadlineMs: number;
  /** When the request arrived, on the clock `now` reads. */
  readonly receivedAt: number;
}

/** A steer request as one delivery carries it. */
export interface SteerRequest {
  readonly text: string;
  readonly run: DisplayedRun;
  readonly key: string;
  /** The request's envelope id: a second delivery of the same request carries the same one. */
  readonly envelopeId: string;
  /** True when the caller is the agent itself. */
  readonly self?: boolean;
}

/** The detail of an answer about the steer a key names. */
export interface SteerStateDetail {
  readonly kind: typeof STEER_STATE_DETAIL;
  readonly id: string;
  readonly state: SteerState;
  readonly code?: "failed-precondition";
}
/** The detail of a refusal because the key names another steer. */
export interface SteerKeyConflictDetail {
  readonly kind: typeof STEER_KEY_CONFLICT_DETAIL;
  readonly heldId?: string;
  readonly heldState: SteerState | "pre-refused";
}

/** The lane's answer. `outcome` describes this request: a repeat never acts. */
export type SteerAnswer =
  | { readonly ok: true; readonly id: string; readonly delivered: "running-turn" }
  | {
      readonly ok: false;
      readonly code: EpErrorCode;
      readonly outcome: "not-executed" | "unknown";
      readonly message: string;
      readonly detail?: SteerStateDetail | SteerKeyConflictDetail;
    };

export interface SteerLaneOptions<H> {
  readonly dispatcher?: SteerDispatcher<H>;
  /** The monotonic clock. Defaults to `performance.now()`. */
  readonly now?: () => number;
  /** Mint a steer id. Defaults to 26 random base32 characters. */
  readonly mintId?: () => string;
  /** Told about a late native answer the lane ignored and about harness errors. */
  readonly warn?: (message: string) => void;
}

interface Entry {
  readonly key: string;
  readonly envelopeId: string;
  readonly digest: string;
  readonly run: string;
  /** `pre-refused` before a hand-over, else the state of the steer. */
  state: SteerState | "pre-refused";
  readonly id?: string;
  /** The first delivery's answer, pending until it settles. */
  readonly reply: Promise<SteerAnswer>;
  /** The deadline of the first delivery, on the lane clock. */
  readonly deadlineAt: number;
  settledAt?: number;
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const runKey = (r: DisplayedRun): string => `${r.threadId}\u0000${r.runId}`;
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function mintSteerId(): string {
  const bytes = new Uint8Array(26);
  crypto.getRandomValues(bytes);
  let id = "";
  for (const b of bytes) id += B32[b & 31];
  return id;
}

/** Cut `message` to {@link STEER_MESSAGE_MAX_BYTES} UTF-8 bytes at a code point. */
export function steerMessage(message: string): string {
  const enc = new TextEncoder();
  if (enc.encode(message).byteLength <= STEER_MESSAGE_MAX_BYTES) return message;
  let out = "";
  for (const ch of message) {
    if (enc.encode(out + ch + "…").byteLength > STEER_MESSAGE_MAX_BYTES) break;
    out += ch;
  }
  return `${out}…`;
}

const refuse = (code: EpErrorCode, message: string, detail?: SteerStateDetail | SteerKeyConflictDetail, outcome: "not-executed" | "unknown" = "not-executed"): SteerAnswer =>
  ({ ok: false, code, outcome, message: steerMessage(message), ...(detail ? { detail } : {}) });

/** The steer lane of one runtime. */
export class SteerLane<H = unknown> {
  private readonly now: () => number;
  private readonly mintId: () => string;
  private readonly keys = new Map<string, Entry>();
  private inFlight: Entry | undefined;
  private attached = 0;

  constructor(private readonly opts: SteerLaneOptions<H> = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.mintId = opts.mintId ?? mintSteerId;
  }

  /** Whether the connector serves `steer` now: the presence flag. */
  served(): boolean {
    const d = this.opts.dispatcher;
    return d !== undefined && typeof d.steerTarget === "function" && typeof d.steer === "function" && d.unsupported?.() === undefined;
  }

  /** An endpoint attaches before it subscribes. Returns its detach, to call after its serve stopped. */
  attach(): () => void {
    this.attached++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.attached--;
    };
  }

  /** How many keys the lane holds now. */
  get held(): number {
    return this.keys.size;
  }

  /** Answer one delivery of a steer request. */
  steer(req: SteerRequest, budget: SteerBudget): Promise<SteerAnswer> {
    if (req.self) return Promise.resolve(refuse("permission-denied", "an agent never steers its own turn"));
    if (!isWellFormedUnicode(req.text)) return Promise.resolve(refuse("bad-request", "the text is not well-formed Unicode"));
    this.expire();
    const held = this.keys.get(req.key);
    if (held) return held.envelopeId === req.envelopeId ? held.reply : Promise.resolve(this.repeat(held, req));
    return Promise.resolve(this.admit(req, budget));
  }

  /** A held key, from another request: the same steer, or a conflicting reuse. */
  private repeat(held: Entry, req: SteerRequest): Promise<SteerAnswer> | SteerAnswer {
    if (held.digest !== sha(req.text) || held.run !== runKey(req.run))
      return refuse("bad-request", "this key already names another steer; mint a new key for every steer", {
        kind: STEER_KEY_CONFLICT_DETAIL, ...(held.id ? { heldId: held.id } : {}), heldState: held.state,
      });
    if (held.state === "pre-refused") return held.reply;
    const detail = (state: SteerState, code?: "failed-precondition"): SteerStateDetail => ({ kind: STEER_STATE_DETAIL, id: held.id!, state, ...(code ? { code } : {}) });
    switch (held.state) {
      case "delivered": return { ok: true, id: held.id!, delivered: "running-turn" };
      case "refused": return refuse("failed-precondition", "the harness refused this steer; nothing was delivered", detail("refused", "failed-precondition"));
      case "unknown": return refuse("internal", "this steer's outcome is not known; it may have been delivered", detail("unknown"));
      default: return refuse("unavailable", "this steer is still with the harness", detail("handed-over"));
    }
  }

  /** A new key: steps 4 to 10. */
  private admit(req: SteerRequest, budget: SteerBudget): SteerAnswer | Promise<SteerAnswer> {
    const preRefuse = (code: EpErrorCode, message: string): SteerAnswer => {
      const answer = refuse(code, message);
      this.keys.set(req.key, {
        key: req.key, envelopeId: req.envelopeId, digest: sha(req.text), run: runKey(req.run), state: "pre-refused",
        reply: Promise.resolve(answer), deadlineAt: budget.receivedAt + budget.deadlineMs,
      });
      return answer;
    };
    const d = this.opts.dispatcher;
    if (!this.served() || d === undefined) {
      const cause = d?.unsupported?.();
      return preRefuse("unimplemented", cause === undefined ? "this agent's connector cannot steer a turn" : `this agent's connector cannot steer a turn now: ${cause}`);
    }
    if (this.attached === 0) return preRefuse("unavailable", "this agent's endpoint is closing");
    if (this.keys.size >= STEER_KEYS_MAX)
      return refuse("resource-exhausted", "this agent holds too many steer keys now; try again shortly", undefined, "unknown");
    let handle: H;
    try {
      handle = d.steerTarget(req.run);
    } catch (e) {
      if (e instanceof SteerRefused) return preRefuse("failed-precondition", `that run is not the one running: ${e.message}`);
      this.opts.warn?.(`steerTarget failed: ${String((e as Error)?.message ?? e)}`);
      return preRefuse("failed-precondition", "the connector could not resolve that run");
    }
    if (this.inFlight) return preRefuse("unavailable", "another steer is still with the harness; send this one again when it settles");
    const remaining = budget.deadlineMs - (this.now() - budget.receivedAt);
    if (remaining < STEER_MIN_BUDGET_MS) return preRefuse("unavailable", "too little of the request's time is left to hand the steer over");
    return this.handOver(req, budget, d, handle);
  }

  /** Step 10: hand over, in the same step as `steerTarget`. */
  private handOver(req: SteerRequest, budget: SteerBudget, d: SteerDispatcher<H>, handle: H): Promise<SteerAnswer> {
    const id = this.mintId();
    let resolve!: (a: SteerAnswer) => void;
    const reply = new Promise<SteerAnswer>((r) => (resolve = r));
    const entry: Entry = {
      key: req.key, envelopeId: req.envelopeId, digest: sha(req.text), run: runKey(req.run), state: "handed-over", id, reply,
      deadlineAt: budget.receivedAt + budget.deadlineMs,
    };
    this.keys.set(req.key, entry);
    this.inFlight = entry;
    const detail = (state: SteerState, code?: "failed-precondition"): SteerStateDetail => ({ kind: STEER_STATE_DETAIL, id, state, ...(code ? { code } : {}) });
    const settle = (state: Exclude<SteerState, "handed-over">, answer: SteerAnswer): void => {
      if (entry.state !== "handed-over") {
        this.opts.warn?.(`steer ${id}: a late ${state} after ${entry.state} was ignored`);
        return;
      }
      entry.state = state;
      entry.settledAt = this.now();
      if (this.inFlight === entry) this.inFlight = undefined;
      clearTimeout(timer);
      resolve(answer);
    };
    const timer = setTimeout(() => settle("unknown", refuse("internal", "the harness did not answer in time; the steer may have been delivered", detail("unknown"), "unknown")), STEER_HANDOVER_MS);
    timer.unref?.();
    let call: Promise<void>;
    try {
      call = d.steer(handle, { id, text: req.text });
    } catch (e) {
      call = Promise.reject(e);
    }
    call.then(
      () => settle("delivered", { ok: true, id, delivered: "running-turn" }),
      (e: unknown) => {
        if (e instanceof SteerRefused) settle("refused", refuse("failed-precondition", "the harness refused this steer; nothing was delivered", detail("refused", "failed-precondition")));
        else {
          this.opts.warn?.(`steer ${id}: the harness failed: ${String((e as Error)?.message ?? e)}`);
          settle("unknown", refuse("internal", "the harness failed; the steer may have been delivered", detail("unknown"), "unknown"));
        }
      },
    );
    return reply;
  }

  /** Drop settled and pre-refused keys past their tail. A handed-over key never expires. */
  private expire(): void {
    const now = this.now();
    for (const [k, e] of this.keys) {
      if (e.state === "handed-over") continue;
      if (Math.max(e.deadlineAt, e.settledAt ?? 0) + STEER_KEY_TAIL_MS <= now) this.keys.delete(k);
    }
  }
}
