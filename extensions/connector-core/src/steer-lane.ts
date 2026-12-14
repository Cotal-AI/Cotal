/**
 * The steer lane: an owner's words handed to the turn the harness is running, with a key the caller
 * makes so that a repeated or duplicated request hands nothing over twice. This module holds the
 * lane's rules and state. It serves no command and declares nothing on the wire: the agent endpoint
 * wires it to the `steer` handler.
 *
 * One lane per runtime (the process and its lifecycle UID, SPEC §6), shared by every serve the runtime
 * opens. Each serve attaches with its own dispatcher and fence and detaches when it starts to stop, so
 * a re-serve with a fresh dispatcher wrapper keeps the keys of the serve before it.
 *
 * One steer is with the harness at a time, from the hand-over until the harness's own answer, also
 * when the 10 s bound already answered `unknown`; another meanwhile is refused at once. A connector
 * that holds the words in its own list, and not yet in the harness's turn, answers at once that they
 * are `pending`: the slot is free, the key stays held until the words settle, and each settle moves
 * the read-back store's row, which is what a page watches. A key binds
 * only when its words reach the harness, and keeps that first steer. Every delivery's reply is kept by
 * its envelope id while its key is held, so a second delivery of one request answers what the first
 * answered. The connector's `steerTarget` is the only judge of which run is open, and the harness's
 * own expected-turn guard decides a hand-over that races the turn's end. Timers are nominal: whichever
 * callback runs first decides, and the other finds the reply settled.
 */
import { createHash } from "node:crypto";
import { isWellFormedUnicode, type CommandState, type EpErrorCode } from "@cotal-ai/core";

/** How long the lane gives the harness to answer one hand-over before it replies `unknown`. */
export const STEER_HANDOVER_MS = 10_000;
/** The caller's budget a steer needs at admission: the hand-over bound plus one second for the reply. */
export const STEER_MIN_BUDGET_MS = 11_000;
/** How long a settled key stays held after the later of its last request's deadline and its settlement. */
export const STEER_KEY_TAIL_MS = 60_000;
/** How many records the lane holds at once: bound keys plus pre-admission refusals kept for their
 *  envelopes' second deliveries. */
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

/** How many steers may wait at once with their words in a connector's own list and not yet in the
 *  harness's turn. The read-back store's reserve holds two steps for each. */
export const STEER_PENDING_MAX = 5;

/** The state of a steer that reached the harness. `pending`: the connector holds the words in its own
 *  list for that turn, and the harness has not taken them yet. */
export type SteerState = "handed-over" | "pending" | "delivered" | "refused" | "unknown";

/** What became of words a connector held: `appended` once the harness accepted them for that turn,
 *  with `messageId` when the connector knows the id its event mapper gives those words in the run;
 *  `dropped` when the turn ended without them. */
export type SteerSettled = { readonly outcome: "appended"; readonly messageId?: string } | { readonly outcome: "dropped" };

/** What a connector resolves `steer` with when it holds the words in its own list: `pending` settles
 *  once the harness accepted them for that turn or the turn ended without them, and rejects when the
 *  connector cannot tell. */
export interface SteerPending {
  readonly pending: Promise<SteerSettled>;
}

/** What the lane tells the read-back store about a steer: the item at its hand-over, the message its
 *  words show as once a connector names it, and the state it settles into. `admit` answers false
 *  when the store can take no more. */
export interface SteerObserver {
  admit(item: { readonly kind: "steer"; readonly id: string; readonly text: string; readonly key: string; readonly run: DisplayedRun }): boolean;
  run?(id: string, run: { readonly threadId: string; readonly runId: string; readonly messageId: string }): void;
  state(id: string, state: CommandState): void;
}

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
   *  or no answer, leaves the outcome unknown. The lane holds its one-at-a-time slot until this
   *  promise settles, so a call that never settles stops later steers on this runtime. A connector
   *  that holds the words in its own list resolves {@link SteerPending} instead, which frees the slot. */
  steer(handle: H, words: { id: string; text: string }): Promise<void | SteerPending>;
  /** Why the connector serves no steer now, or undefined while it does. */
  unsupported?(): string | undefined;
  /** Where its steers reach the turn, shown in presence when the connector can say. */
  readonly reach?: "next-request" | "tool-boundary";
  /** How its steers' words show in the harness's own record, shown in presence when it can say. */
  readonly as?: "user" | "note";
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
  readonly heldId: string;
  readonly heldState: SteerState;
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

export interface SteerLaneOptions {
  /** The monotonic clock. Defaults to `performance.now()`. */
  readonly now?: () => number;
  /** Mint a steer id. Defaults to 26 random base32 characters. */
  readonly mintId?: () => string;
  /** Told about a late native answer and about harness errors. */
  readonly warn?: (message: string) => void;
  /** The read-back store each steer is admitted to, for a serve that attaches with none of its own. */
  readonly observer?: SteerObserver;
}

/** One serve's hold on the lane: its dispatcher, and whether it may still hand words over. */
export interface SteerAttachment<H = unknown> {
  /** Whether this serve's connector serves `steer` now: the presence flag. */
  served(): boolean;
  /** Where its steers reach the turn, while it serves steer and the connector says. */
  reach(): "next-request" | "tool-boundary" | undefined;
  /** How its steers' words show in the harness's own record, while it serves steer and the connector says. */
  as(): "user" | "note" | undefined;
  /** Answer one delivery that reached this serve. `signal` is the serve's: once it aborts, nothing is
   *  handed over through this attachment. */
  steer(req: SteerRequest, budget: SteerBudget, signal?: AbortSignal): Promise<SteerAnswer>;
  /** Stop handing words over through this serve. Call when it starts to stop, before it drains. */
  detach(): void;
}

/** A key bound to the steer whose words reached the harness. */
interface Bound {
  readonly key: string;
  readonly id: string;
  readonly digest: string;
  readonly run: string;
  state: SteerState;
  /** The envelope of the request that handed the words over, and its reply, pending until it settles. */
  readonly firstEnvelope: string;
  readonly first: Promise<SteerAnswer>;
  /** Each later envelope's own first reply under this key. */
  readonly replies: Map<string, SteerAnswer>;
  /** The latest deadline of a request that met this key, on the lane clock. */
  heldUntil: number;
  /** When the harness answered, or `undefined` while it has not. */
  nativeAt?: number;
}

/** A pre-admission refusal kept only for its envelope's second delivery. It binds no key. */
interface Refusal {
  readonly answer: SteerAnswer;
  readonly heldUntil: number;
}

interface Attached<H> {
  readonly dispatcher: SteerDispatcher<H> | undefined;
  readonly observer: SteerObserver | undefined;
  open: boolean;
}

const isHeld = (r: unknown): r is SteerPending =>
  typeof r === "object" && r !== null && typeof (r as { pending?: { then?: unknown } }).pending?.then === "function";

/** What the read-back store shows a steer that settled: the harness accepted the words, did not take them,
 *  or the connector cannot say. */
function storeState(state: "delivered" | "refused" | "unknown"): CommandState {
  if (state === "delivered") return { kind: "started" };
  if (state === "refused") return { kind: "refused", code: "failed-precondition", message: "the harness did not take these words into the turn" };
  return { kind: "unknown", code: "internal", message: "the words may or may not have reached the turn" };
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const PENDING_MESSAGE = "the words are accepted and wait for their turn to take them; ask again with the same key to read whether it did";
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

const servesSteer = (d: SteerDispatcher<unknown> | undefined): boolean =>
  d !== undefined && typeof d.steerTarget === "function" && typeof d.steer === "function" && d.unsupported?.() === undefined;

/** The steer lane of one runtime. */
export class SteerLane<H = unknown> {
  private readonly now: () => number;
  private readonly mintId: () => string;
  private readonly keys = new Map<string, Bound>();
  private readonly refusals = new Map<string, Refusal>();
  private readonly attachments = new Set<Attached<H>>();
  /** The steer whose words are with the harness: from the hand-over until its native answer. */
  private withHarness: Bound | undefined;
  /** How many steers' words are pending in a connector's list. */
  private waiting = 0;

  constructor(private readonly opts: SteerLaneOptions = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.mintId = opts.mintId ?? mintSteerId;
  }

  /** A serve attaches before it subscribes, with its own dispatcher and the store it keeps. */
  attach(dispatcher: SteerDispatcher<H> | undefined, observer?: SteerObserver): SteerAttachment<H> {
    const a: Attached<H> = { dispatcher, observer: observer ?? this.opts.observer, open: true };
    this.attachments.add(a);
    return {
      served: () => a.open && servesSteer(dispatcher as SteerDispatcher<unknown> | undefined),
      reach: () => (a.open && servesSteer(dispatcher as SteerDispatcher<unknown> | undefined) ? dispatcher?.reach : undefined),
      as: () => (a.open && servesSteer(dispatcher as SteerDispatcher<unknown> | undefined) ? dispatcher?.as : undefined),
      steer: (req, budget, signal) => this.steer(a, req, budget, signal),
      detach: () => {
        a.open = false;
        this.attachments.delete(a);
      },
    };
  }

  /** How many records the lane holds now: bound keys, the later replies kept under them, and kept
   *  pre-admission refusals. Drops what is past its tail first. */
  get held(): number {
    this.expire();
    return this.keys.size + this.refusals.size + this.laterReplies;
  }

  /** The later replies kept under bound keys, counted toward {@link STEER_KEYS_MAX}. */
  private laterReplies = 0;

  /** Whether a steer's words are with the harness now. */
  get busy(): boolean {
    return this.withHarness !== undefined;
  }

  private steer(a: Attached<H>, req: SteerRequest, budget: SteerBudget, signal?: AbortSignal): Promise<SteerAnswer> {
    if (req.self) return Promise.resolve(refuse("permission-denied", "an agent never steers its own turn"));
    if (!isWellFormedUnicode(req.text)) return Promise.resolve(refuse("bad-request", "the text is not well-formed Unicode"));
    this.expire();
    const deadlineAt = budget.receivedAt + budget.deadlineMs;
    // An envelope refused before any hand-over answers that refusal again, also when a later request
    // has since bound its key.
    const kept = this.refusals.get(req.envelopeId);
    if (kept) return Promise.resolve(kept.answer);
    const bound = this.keys.get(req.key);
    if (bound) return this.repeat(bound, req, deadlineAt);
    return Promise.resolve(this.admit(a, req, budget, deadlineAt, signal));
  }

  /** A bound key: the first request again, a later one with the same words and run, or a conflict. */
  private repeat(bound: Bound, req: SteerRequest, deadlineAt: number): Promise<SteerAnswer> {
    bound.heldUntil = Math.max(bound.heldUntil, deadlineAt);
    if (req.envelopeId === bound.firstEnvelope) return bound.first;
    const earlier = bound.replies.get(req.envelopeId);
    if (earlier) return Promise.resolve(earlier);
    let answer: SteerAnswer;
    if (bound.digest !== sha(req.text) || bound.run !== runKey(req.run)) {
      answer = refuse("bad-request", "this key already names another steer; mint a new key for every steer", {
        kind: STEER_KEY_CONFLICT_DETAIL, heldId: bound.id, heldState: bound.state,
      });
    } else {
      const detail = (state: SteerState, code?: "failed-precondition"): SteerStateDetail => ({ kind: STEER_STATE_DETAIL, id: bound.id, state, ...(code ? { code } : {}) });
      switch (bound.state) {
        case "delivered": answer = { ok: true, id: bound.id, delivered: "running-turn" }; break;
        case "refused": answer = refuse("failed-precondition", "the harness refused this steer; nothing was delivered", detail("refused", "failed-precondition")); break;
        case "unknown": answer = refuse("internal", "this steer's outcome is not known; it may have been delivered", detail("unknown")); break;
        case "pending": answer = refuse("unavailable", PENDING_MESSAGE, detail("pending")); break;
        default: answer = refuse("unavailable", "this steer is still with the harness; ask again with the same key once it settles", detail("handed-over"));
      }
    }
    // Kept for this envelope's second delivery while the lane has room; at the cap it is answered
    // and not kept.
    if (this.held < STEER_KEYS_MAX) {
      bound.replies.set(req.envelopeId, answer);
      this.laterReplies++;
    }
    return Promise.resolve(answer);
  }

  /** A key that binds nothing yet: the admission steps. */
  private admit(a: Attached<H>, req: SteerRequest, budget: SteerBudget, deadlineAt: number, signal?: AbortSignal): SteerAnswer | Promise<SteerAnswer> {
    // Every refusal below binds no key. Its reply is kept for its envelope's second delivery while
    // the lane has room, and the cap is checked before any record is made.
    const atCap = this.held >= STEER_KEYS_MAX;
    const preRefuse = (code: EpErrorCode, message: string): SteerAnswer => {
      const answer = refuse(code, message);
      if (!atCap) this.refusals.set(req.envelopeId, { answer, heldUntil: deadlineAt });
      return answer;
    };
    const d = a.dispatcher;
    if (!servesSteer(d as SteerDispatcher<unknown> | undefined) || d === undefined) {
      const cause = d?.unsupported?.();
      return preRefuse("unimplemented", cause === undefined ? "this agent's connector cannot steer a turn" : `this agent's connector cannot steer a turn now: ${cause}`);
    }
    if (!a.open || signal?.aborted) return preRefuse("unavailable", "this agent's endpoint is closing");
    if (atCap) return refuse("resource-exhausted", "this agent holds too many steer keys now; try again shortly", undefined, "unknown");
    let handle: H;
    try {
      handle = d.steerTarget(req.run);
    } catch (e) {
      if (e instanceof SteerRefused) return preRefuse("failed-precondition", `that run is not the one running: ${e.message}`);
      this.opts.warn?.(`steerTarget failed: ${String((e as Error)?.message ?? e)}`);
      return preRefuse("failed-precondition", "the connector could not resolve that run");
    }
    // `steerTarget` is the connector's code and may have started a close: check the fence again in
    // the step that hands over.
    if (!a.open || signal?.aborted) return preRefuse("unavailable", "this agent's endpoint is closing");
    if (this.withHarness) return preRefuse("unavailable", "another steer is still with the harness; once it settles, send these words again under a new key");
    const remaining = budget.deadlineMs - (this.now() - budget.receivedAt);
    if (remaining < STEER_MIN_BUDGET_MS) return preRefuse("unavailable", "too little of the request's time is left to hand the steer over");
    if (this.waiting >= STEER_PENDING_MAX) return preRefuse("resource-exhausted", `${STEER_PENDING_MAX} steers already wait for their turn to take them; try again once one settles`);
    const id = this.mintId();
    if (a.observer && !a.observer.admit({ kind: "steer", id, text: req.text, key: req.key, run: req.run }))
      return preRefuse("resource-exhausted", "this agent's read-back store takes nothing more now; try again later");
    return this.handOver(a, id, req, deadlineAt, d, handle);
  }

  /** Hand over, in the same step as `steerTarget`. */
  private handOver(a: Attached<H>, id: string, req: SteerRequest, deadlineAt: number, d: SteerDispatcher<H>, handle: H): Promise<SteerAnswer> {
    let resolve!: (a: SteerAnswer) => void;
    const first = new Promise<SteerAnswer>((r) => (resolve = r));
    const bound: Bound = {
      key: req.key, id, digest: sha(req.text), run: runKey(req.run), state: "handed-over", firstEnvelope: req.envelopeId, first,
      replies: new Map(), heldUntil: deadlineAt,
    };
    this.keys.set(req.key, bound);
    this.withHarness = bound;
    const detail = (state: SteerState, code?: "failed-precondition"): SteerStateDetail => ({ kind: STEER_STATE_DETAIL, id, state, ...(code ? { code } : {}) });
    const tell = (state: "delivered" | "refused" | "unknown"): void => a.observer?.state(id, storeState(state));
    let replied = false;
    const reply = (state: Exclude<SteerState, "handed-over">, answer: SteerAnswer): void => {
      if (replied) return;
      replied = true;
      bound.state = state;
      clearTimeout(timer);
      if (state !== "pending") tell(state);
      resolve(answer);
    };
    // The harness's own answer ends the hand-over, whenever it comes. Before the bound it is the
    // reply; after the bound replied `unknown` it frees the slot and starts the key's tail, and the
    // key keeps saying `unknown`, as the first reply did.
    const native = (state: Exclude<SteerState, "handed-over">, answer: SteerAnswer): void => {
      bound.nativeAt = this.now();
      if (this.withHarness === bound) this.withHarness = undefined;
      if (replied) {
        if (bound.state !== state) this.opts.warn?.(`steer ${id}: the harness answered ${state} after the lane replied ${bound.state}; the key keeps ${bound.state}`);
        return;
      }
      reply(state, answer);
    };
    const timer = setTimeout(() => reply("unknown", refuse("internal", "the harness did not answer in time; the steer may have been delivered", detail("unknown"), "unknown")), STEER_HANDOVER_MS);
    timer.unref?.();
    // The connector holds the words in its own list. The hand-over slot is free again, the key stays
    // held until the words settle, and each settle moves the store's row, which is what a page watches.
    // Appended words the connector can name are placed in the store's row before it says delivered.
    const outcomeOf = (s: SteerSettled): "delivered" | "refused" => {
      if (s.outcome === "dropped") return "refused";
      if (s.messageId !== undefined) a.observer?.run?.(id, { threadId: req.run.threadId, runId: req.run.runId, messageId: s.messageId });
      return "delivered";
    };
    const held = (settling: Promise<SteerSettled>): void => {
      if (this.withHarness === bound) this.withHarness = undefined;
      if (replied) {
        // The 10 s bound answered `unknown` before the connector said it held the words. The key keeps
        // that first answer, but the store's row is the owner's record of what became of the words, so
        // it follows what the connector learns next. A connector that cannot tell leaves it `unknown`.
        bound.nativeAt = this.now();
        this.opts.warn?.(`steer ${id}: the connector held the words after the lane replied ${bound.state}; the key keeps ${bound.state}`);
        settling.then((s) => tell(outcomeOf(s)), () => {});
        return;
      }
      this.waiting++;
      reply("pending", refuse("unavailable", PENDING_MESSAGE, detail("pending"), "unknown"));
      const settled = (state: "delivered" | "refused" | "unknown"): void => {
        this.waiting--;
        bound.state = state;
        bound.nativeAt = this.now();
        tell(state);
      };
      settling.then(
        (s) => settled(outcomeOf(s)),
        (e: unknown) => {
          this.opts.warn?.(`steer ${id}: the connector could not say whether the harness took the words: ${String((e as Error)?.message ?? e)}`);
          settled("unknown");
        },
      );
    };
    let call: Promise<void | SteerPending>;
    try {
      call = d.steer(handle, { id, text: req.text });
    } catch (e) {
      call = Promise.reject(e);
    }
    call.then(
      (result) => (isHeld(result) ? held(result.pending) : native("delivered", { ok: true, id, delivered: "running-turn" })),
      (e: unknown) => {
        if (e instanceof SteerRefused) native("refused", refuse("failed-precondition", "the harness refused this steer; nothing was delivered", detail("refused", "failed-precondition")));
        else {
          this.opts.warn?.(`steer ${id}: the harness failed: ${String((e as Error)?.message ?? e)}`);
          native("unknown", refuse("internal", "the harness failed; the steer may have been delivered", detail("unknown"), "unknown"));
        }
      },
    );
    return first;
  }

  /** Drop what is past its tail. A key whose words are still with the harness never expires. */
  private expire(): void {
    const now = this.now();
    for (const [k, b] of this.keys) {
      if (b.nativeAt === undefined) continue;
      if (Math.max(b.heldUntil, b.nativeAt) + STEER_KEY_TAIL_MS > now) continue;
      this.laterReplies -= b.replies.size;
      this.keys.delete(k);
    }
    for (const [env, r] of this.refusals) if (r.heldUntil + STEER_KEY_TAIL_MS <= now) this.refusals.delete(env);
  }
}
