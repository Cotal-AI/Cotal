/**
 * The session-steer lane (SPEC 13.22, revision 18): the owner's words handed once to the harness
 * session, for a harness that takes a person's words while it works but cannot pin them to one turn.
 * The lane holds the rules and the state; `agent-session-steer.ts` is its wire face.
 *
 * One lane per runtime id, as the steer lane. It shares nothing with `steer`: its own key records and
 * its own hand-over slot. Every check and the dispatch run in one synchronous step, so of two requests
 * with one key the second always sees the first's record.
 *
 * Replay is by key only. A key binds at dispatch, to the caller principal, the addressed lifecycle,
 * the runtime and the text, and keeps the answer once it is given. A bound key is answered from its
 * record before anything else is checked about the agent. A lookup never dispatches: with no record it
 * is `not-found`. A refusal before dispatch binds and keeps nothing. A repeat whose answer is not given yet waits for it within its own request
 * time, and never dispatches. A record is kept at least {@link SESSION_STEER_KEEP_MS} after its
 * answer; at {@link SESSION_STEER_KEYS_MAX} records the oldest past that is reclaimed, and with none
 * the request is refused. A reclaimed key is forgotten.
 *
 * The answer claims only what a native signal proved. The connector resolves at the first one; with
 * none in {@link SESSION_STEER_SIGNAL_MS}, the answer is `handed-over` only when the connector
 * reported a positive hand-over signal for this request, and `unavailable`, `unknown` otherwise.
 */
import { createHash } from "node:crypto";
import { AGENT_SESSION_STEER_KEY_CONFLICT_DETAIL, isWellFormedUnicode, type EpErrorCode, type SessionSteerOutput, type SessionSteerState } from "@cotal-ai/core";

/** How long the lane waits for the first native signal. */
export const SESSION_STEER_SIGNAL_MS = 10_000;
/** The request time a new send needs: the signal bound plus one second for the reply. */
export const SESSION_STEER_MIN_BUDGET_MS = 11_000;
/** How long a record is kept at least after its answer. */
export const SESSION_STEER_KEEP_MS = 15 * 60_000;
/** How many key records one runtime holds. */
export const SESSION_STEER_KEYS_MAX = 256;
/** How many repeats may wait at once for one unanswered key. */
export const SESSION_STEER_WAITERS_MAX = 8;

/** What a native signal proved, and whether the harness admitted other words than were sent. */
export interface SessionSteerSignal {
  readonly state: Exclude<SessionSteerState, "handed-over">;
  readonly changed?: boolean;
}

/** The harness positively refused the words before any effect. Throw it only for a refusal the
 *  connector identifies as coming before the harness did anything with the request. */
export class SessionSteerRefused extends Error {
  override readonly name = "SessionSteerRefused";
}

/** The connector found at the send that it does not serve `session-steer` now. It wrote nothing. */
export class SessionSteerUnserved extends Error {
  override readonly name = "SessionSteerUnserved";
}

/** What a connector provides to serve `session-steer`. */
export interface SessionSteerDispatcher {
  /** Why the connector does not serve now, or undefined while it does: the version check passed and
   *  the native session is attached. */
  unsupported(): string | undefined;
  /** Hand the words over once, under the id Cotal chose. Subscribe to the native signals before the
   *  write. Resolve at the first signal named for this harness, call `handedOver` when the harness
   *  positively received the request, and throw {@link SessionSteerRefused} only as it says. Stop
   *  listening when `signal` aborts. Never resend. */
  send(words: { readonly id: string; readonly text: string }, handedOver: () => void, signal: AbortSignal): Promise<SessionSteerSignal>;
  /** Why the connector refuses a send now while it still serves, such as a seat that is stopping or
   *  asleep, else undefined. Checked before dispatch, so such a refusal binds no key. */
  refuseNow?(): string | undefined;
  /** The earliest boundary where the harness can add the words, when the connector can say. */
  reach?(): "next-request" | "tool-boundary" | undefined;
  /** How the words show in the harness's own record, when the connector can say. */
  as?(): "user" | "note" | undefined;
  /** Called once when the endpoint opens; the connector calls `changed` whenever {@link unsupported}
   *  may have changed, so presence follows it. */
  watch?(changed: () => void): void;
}

/** A request as one delivery carries it. */
export interface SessionSteerRequest {
  readonly text: string;
  readonly key: string;
  /** The caller principal, `owner.actor`. */
  readonly caller: string;
  /** The addressed lifecycle and runtime. */
  readonly lifecycle: string;
  readonly runtime: string;
  /** The caller is the agent itself. */
  readonly self: boolean;
  /** The request's deadline, and when it arrived, on the lane's clock. */
  readonly deadlineMs: number;
  readonly receivedAt: number;
  /** Only read the key's record: never dispatch. */
  readonly lookup?: boolean;
}

export type SessionSteerAnswer =
  | { readonly ok: true; readonly output: SessionSteerOutput }
  | { readonly ok: false; readonly code: EpErrorCode; readonly outcome: "not-executed" | "unknown"; readonly message: string; readonly heldId?: string };

/** One serve's hold on the lane. */
export interface SessionSteerAttachment {
  served(): boolean;
  reach(): "next-request" | "tool-boundary" | undefined;
  as(): "user" | "note" | undefined;
  send(req: SessionSteerRequest, signal?: AbortSignal): Promise<SessionSteerAnswer>;
  detach(): void;
}

interface Bound {
  readonly id: string;
  readonly binding: string;
  answer?: SessionSteerAnswer;
  answeredAt?: number;
  readonly answered: Promise<SessionSteerAnswer>;
  waiters: number;
}

export interface SessionSteerLaneOptions {
  readonly now?: () => number;
  readonly mintId?: () => string;
  readonly warn?: (message: string) => void;
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function mintId(): string {
  const bytes = new Uint8Array(26);
  crypto.getRandomValues(bytes);
  let id = "";
  for (const b of bytes) id += B32[b & 31];
  return id;
}

const refuse = (code: EpErrorCode, message: string, outcome: "not-executed" | "unknown" = "not-executed"): SessionSteerAnswer =>
  ({ ok: false, code, outcome, message });
const UNKNOWN = (why: string): SessionSteerAnswer => refuse("unavailable", `it is not known whether the words arrived: ${why}`, "unknown");
const bindingOf = (r: SessionSteerRequest): string =>
  [r.caller, r.lifecycle, r.runtime, createHash("sha256").update(r.text, "utf8").digest("hex")].join("\u0000");
const codePoints = (s: string): number => { let n = 0; for (const _ of s) n++; return n; };

/** The session-steer lane of one runtime. */
export class SessionSteerLane {
  private readonly now: () => number;
  private readonly mint: () => string;
  private readonly keys = new Map<string, Bound>();
  private slot: Bound | undefined;

  constructor(private readonly opts: SessionSteerLaneOptions = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.mint = opts.mintId ?? mintId;
  }

  /** A serve attaches before it subscribes. `authed` says the mesh authenticates the owner caller. */
  attach(dispatcher: SessionSteerDispatcher | undefined, authed: boolean): SessionSteerAttachment {
    let open = true;
    const served = (): boolean => open && authed && dispatcher !== undefined && dispatcher.unsupported() === undefined;
    return {
      served,
      reach: () => (served() ? dispatcher?.reach?.() : undefined),
      as: () => (served() ? dispatcher?.as?.() : undefined),
      send: (req, signal) => this.send({ dispatcher, authed, open: () => open && signal?.aborted !== true }, req),
      detach: () => { open = false; },
    };
  }

  /** How many key records the lane holds. */
  get held(): number { return this.keys.size; }
  /** Whether a send holds the hand-over slot. */
  get busy(): boolean { return this.slot !== undefined; }

  private send(a: { dispatcher: SessionSteerDispatcher | undefined; authed: boolean; open(): boolean }, req: SessionSteerRequest): Promise<SessionSteerAnswer> {
    if (!a.authed) return Promise.resolve(refuse("unimplemented", "this mesh does not authenticate the owner caller, so this agent serves no session steer"));
    if (req.self) return Promise.resolve(refuse("permission-denied", "an agent never steers its own session"));
    if (!isWellFormedUnicode(req.text) || codePoints(req.text) > 16384)
      return Promise.resolve(refuse("bad-request", "the text must be 1 to 16,384 code points of well-formed Unicode"));
    // A bound key answers from its record, even once the connector stops serving or the agent stops.
    const bound = this.keys.get(req.key);
    if (bound) return this.repeat(bound, req);
    if (req.lookup) return Promise.resolve(refuse("not-found", "this agent has no record of that key, so whether the words arrived is not known"));
    const cause = a.dispatcher?.unsupported();
    if (!a.dispatcher || cause !== undefined)
      return Promise.resolve(refuse("unimplemented", `this agent's connector serves no session steer${cause ? ` now: ${cause}` : ""}`));
    return this.admit(a.dispatcher, a.open, req);
  }

  /** A key already bound: a conflict, the stored answer, or a wait for it. Never a dispatch. */
  private repeat(bound: Bound, req: SessionSteerRequest): Promise<SessionSteerAnswer> {
    if (bound.binding !== bindingOf(req))
      return Promise.resolve({ ...refuse("bad-request", "this key is bound to another session steer; mint a new key for every send"), heldId: bound.id });
    if (bound.answer) return Promise.resolve(bound.answer);
    const left = req.deadlineMs - (this.now() - req.receivedAt) - 1_000;
    if (left <= 0 || bound.waiters >= SESSION_STEER_WAITERS_MAX) return Promise.resolve(UNKNOWN("the first request under this key has no answer yet"));
    bound.waiters++;
    return new Promise<SessionSteerAnswer>((resolve) => {
      const timer = setTimeout(() => resolve(UNKNOWN("the first request under this key had no answer within this request's time")), left);
      timer.unref?.();
      void bound.answered.then((answer) => { clearTimeout(timer); resolve(answer); });
    }).finally(() => { bound.waiters--; });
  }

  /** Room for one more record: reclaim the oldest record answered at least the keep time ago. */
  private room(): boolean {
    if (this.keys.size < SESSION_STEER_KEYS_MAX) return true;
    let oldest: [string, number] | undefined;
    for (const [k, b] of this.keys)
      if (b.answeredAt !== undefined && this.now() - b.answeredAt >= SESSION_STEER_KEEP_MS && (!oldest || b.answeredAt < oldest[1])) oldest = [k, b.answeredAt];
    if (!oldest) return false;
    this.keys.delete(oldest[0]);
    return true;
  }

  private admit(d: SessionSteerDispatcher, open: () => boolean, req: SessionSteerRequest): Promise<SessionSteerAnswer> {
    if (!open()) return Promise.resolve(refuse("unavailable", "this agent is stopping"));
    const held = d.refuseNow?.();
    if (held !== undefined) return Promise.resolve(refuse("unavailable", held));
    if (this.slot) return Promise.resolve(refuse("unavailable", "another session steer is being handed over; send again under a new key"));
    if (req.deadlineMs - (this.now() - req.receivedAt) < SESSION_STEER_MIN_BUDGET_MS)
      return Promise.resolve(refuse("unavailable", "too little of the request's time is left to hand the words over and answer"));
    // Room is reclaimed only for a call that dispatches, in the step that binds its key.
    if (!this.room()) return Promise.resolve(refuse("resource-exhausted", "this agent holds too many session-steer keys now; try again later"));
    return this.dispatch(d, req);
  }

  /** Bind, take the slot and dispatch, in the step that admitted the request. */
  private dispatch(d: SessionSteerDispatcher, req: SessionSteerRequest): Promise<SessionSteerAnswer> {
    let resolve!: (a: SessionSteerAnswer) => void;
    const bound: Bound = { id: this.mint(), binding: bindingOf(req), answered: new Promise((r) => (resolve = r)), waiters: 0 };
    this.keys.set(req.key, bound);
    this.slot = bound;
    const abort = new AbortController();
    let handed = false;
    const answer = (a: SessionSteerAnswer): void => {
      if (bound.answer) return;
      bound.answer = a;
      bound.answeredAt = this.now();
      clearTimeout(timer);
      abort.abort();
      if (this.slot === bound) this.slot = undefined;
      resolve(a);
    };
    const timer = setTimeout(() => answer(handed
      ? { ok: true, output: { id: bound.id, state: "handed-over" } }
      : UNKNOWN("no native signal came within 10 s")), SESSION_STEER_SIGNAL_MS);
    timer.unref?.();
    let call: Promise<SessionSteerSignal>;
    try {
      call = d.send({ id: bound.id, text: req.text }, () => { handed = true; }, abort.signal);
    } catch (e) {
      call = Promise.reject(e);
    }
    call.then(
      (s) => answer({ ok: true, output: { id: bound.id, state: s.state, ...(s.changed ? { changed: true as const } : {}) } }),
      (e: unknown) => {
        if (e instanceof SessionSteerUnserved) return answer(refuse("unimplemented", `this agent's connector serves no session steer now: ${e.message}`));
        if (e instanceof SessionSteerRefused) return answer(refuse("failed-precondition", `the harness refused the words before taking them: ${e.message}`));
        this.opts.warn?.(`session steer ${bound.id}: ${String((e as Error)?.message ?? e)}`);
        answer(UNKNOWN("the harness answered with an error that does not show whether it took them"));
      },
    );
    return bound.answered;
  }
}

/** The detail a key conflict carries. */
export const sessionSteerConflict = (heldId: string) => ({ kind: AGENT_SESSION_STEER_KEY_CONFLICT_DETAIL, heldId });
