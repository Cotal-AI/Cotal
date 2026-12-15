/**
 * What the session needs to steer a running turn (SPEC 13.22 `steer`, agent cluster revision 9): a
 * key for one steer, and the steer's own state read from a refusal's one detail.
 *
 * A key binds to a steer when the agent hands the words over and then keeps its first answer, so the
 * same key, text and run sent again hands nothing over and answers what the first did. That is how a
 * caller learns what became of a steer whose answer it lost; a new key would be a new steer.
 */
import type { CommandState } from "@cotal-ai/core/agent-contract";

/** The detail kind that carries a steer's own state on a refusal. */
export const STEER_STATE_DETAIL = "ai.cotal.agent.steer-state";
/** The detail kind of a refusal whose key is bound to another steer. */
export const STEER_KEY_CONFLICT_DETAIL = "ai.cotal.agent.steer-key-conflict";

/** How long after a steer was first sent the session still asks the agent about it under its key.
 *  The agent holds a key for 60 s after the later of its request's deadline and the harness's answer
 *  (SPEC 13.22), and the harness answers within 10 s; a caller's deadline adds at most the host's
 *  20 s. Past this, the key may be gone and the same request would be a new steer. */
export const STEER_KEY_HELD_MS = 60_000;

/** At most this many steer keys are held at once, as many as the agent holds records (SPEC 13.22).
 *  A key leaves only when its {@link STEER_KEY_HELD_MS} has passed, never to make room: past the
 *  bound a new steer is refused before anything is sent. */
export const STEER_KEYS_MAX = 256;

/** The platform's monotonic clock, in milliseconds: `performance.now()` in a browser and in Node. */
const monotonic = (): number => globalThis.performance.now();

/** One steer key the session made: where it went, when, with what, whether a request under it is
 *  still out, and whether the agent is known to have bound it. */
export interface SteerKeyRecord {
  readonly pin: { readonly uid: string; readonly runtimeId: string };
  /** When it was first sent, on the reader's wall clock, for display. */
  readonly sentAt: number;
  /** When it was first sent, on the monotonic clock: the only time its age is measured from, so a
   *  wall clock set back never makes an expired key look young. */
  readonly sentTick: number;
  readonly text: string;
  readonly run: SteerRun;
  inFlight: boolean;
  /** The agent answered for this key: a reply naming the steer's item, or a refusal carrying the
   *  steer's own state. Only then does the agent hold it (SPEC 13.22 binds a key at the hand-over),
   *  and only then is asking again a lookup. */
  bound: boolean;
}

/** How a request under a key ended, as {@link SteerKeys.settle} takes it. */
export type SteerKeyOutcome =
  /** The agent answered for the key: it is bound, and asking again is a lookup. */
  | "bound"
  /** Refused before the hand-over: no key was bound, and the reservation goes. */
  | "free"
  /** No answer says whether the words were handed over: the key is kept so it is never made again,
   *  but asking again under it could be a new steer, so it is not sent. */
  | "unknown";

/**
 * The steer keys a session made, kept apart from the rows it shows (review-3 N1): a row can be dropped
 * to bound the display, but asking again under a key is safe only while the session still knows
 * where and when that key went. A key enters before its first request is sent, so a second request
 * under it while the first is out is refused rather than racing it, and leaves only once the agent
 * may have let it go. A key the session does not hold is never sent as a lookup: it cannot tell a
 * key it forgot from a new one, and a new one would hand the words over again.
 */
export class SteerKeys {
  private readonly keys = new Map<string, SteerKeyRecord>();

  /** `now` is the wall clock a record shows; `elapsed` is a monotonic clock in milliseconds that
   *  measures a key's age. */
  constructor(private readonly now: () => number, private readonly max = STEER_KEYS_MAX, private readonly elapsed: () => number = monotonic) {}

  /** Drop the keys past their {@link STEER_KEY_HELD_MS}, to make room for a new one. A key past its
   *  time is refused by {@link again} whether or not it was dropped. */
  private sweep(): void {
    const tick = this.elapsed();
    for (const [key, r] of this.keys) if (!r.inFlight && tick - r.sentTick > STEER_KEY_HELD_MS) this.keys.delete(key);
  }

  /** Reserve a fresh key for a new steer. Throws, sending nothing, when {@link STEER_KEYS_MAX} keys
   *  are still held. */
  reserve(key: string, pin: SteerKeyRecord["pin"], text: string, run: SteerRun): SteerKeyRecord {
    this.sweep();
    if (this.keys.has(key)) throw new Error("a steer under this key is already held; it is not sent again as a new steer");
    if (this.keys.size >= this.max) throw new Error(`the session holds ${this.max} steer keys the agent may still hold; it sends no new steer until one expires`);
    const record: SteerKeyRecord = { pin: { uid: pin.uid, runtimeId: pin.runtimeId }, sentAt: this.now(), sentTick: this.elapsed(), text, run: { threadId: run.threadId, runId: run.runId }, inFlight: true, bound: false };
    this.keys.set(key, record);
    return record;
  }

  /** Take the record for asking again under `key`, marked in flight. Throws, sending nothing, when
   *  the session holds no such key, the agent never answered for it, it has expired, a request under
   *  it is still out, or the text or run differ from the first request (the agent would refuse those,
   *  and they are not a lookup). */
  again(key: string, current: SteerKeyRecord["pin"], text: string, run: SteerRun): SteerKeyRecord {
    const r = this.keys.get(key);
    if (!r) throw new Error("this session holds no steer under this key, so it cannot tell whether the agent still holds it; it is not sent");
    if (r.inFlight) throw new Error("a request under this steer key is still out; wait for its answer before asking again");
    if (!r.bound) throw new Error("the agent never answered for this steer, so it may hold no key for it and asking again could hand the words over as a new steer; it is not sent. Its read-back list shows whether the words arrived");
    if (this.elapsed() - r.sentTick > STEER_KEY_HELD_MS) throw new Error("the agent no longer holds this steer's key, so asking again could hand the words over twice; it is not sent again");
    if (r.pin.runtimeId !== current.runtimeId || r.pin.uid !== current.uid) throw new Error("the steer under this key went to another run of the agent, which no longer answers for it; it is not sent again");
    if (r.text !== text || r.run.threadId !== run.threadId || r.run.runId !== run.runId) throw new Error("asking again under a steer key takes the same text and run as the first request");
    r.inFlight = true;
    return r;
  }

  /** The request under `key` answered or failed, as `outcome` says. A key the agent answered for
   *  stays bound; one refused before the hand-over goes; one with no answer stays held, unbound. */
  settle(key: string, outcome: SteerKeyOutcome): void {
    const r = this.keys.get(key);
    if (!r) return;
    if (outcome === "free" && !r.bound) { this.keys.delete(key); return; }
    r.inFlight = false;
    if (outcome === "bound") r.bound = true;
  }

  /** The record held for `key`, if any. */
  get(key: string): SteerKeyRecord | undefined {
    return this.keys.get(key);
  }

  get size(): number {
    return this.keys.size;
  }
}

/** The run a steer is for, as the transcript shows it. */
export interface SteerRun {
  readonly threadId: string;
  readonly runId: string;
}

const KEY_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** A fresh steer key: 22 characters of `[A-Za-z0-9_-]` (132 bits) from the platform's random source,
 *  inside the 16 to 64 the agent takes. */
export function steerKey(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(22));
  let key = "";
  for (const b of bytes) key += KEY_ALPHABET[b & 63];
  return key;
}

/** A steer's state from a `steer-state` detail, as the read-back list would show it: `handed-over`
 *  and `pending` (the words wait in the connector's own list for their turn to take them) are `taken`,
 *  `delivered` is `started`. Undefined for a detail that is not one, and for a state this reader does
 *  not know, which a newer agent may add. */
export function steerState(detail: { readonly kind: string; readonly [key: string]: unknown } | undefined): { id: string; state: CommandState } | undefined {
  if (detail?.kind !== STEER_STATE_DETAIL || typeof detail.id !== "string" || detail.id.length === 0) return undefined;
  const code = detail.code;
  switch (detail.state) {
    case "handed-over":
    case "pending": return { id: detail.id, state: { kind: "taken" } };
    case "delivered": return { id: detail.id, state: { kind: "started" } };
    case "refused":
      return code === "not-found" || code === "failed-precondition" || code === "unavailable"
        ? { id: detail.id, state: { kind: "refused", code, message: "the agent's harness refused the words" } }
        : undefined;
    case "unknown": return { id: detail.id, state: { kind: "unknown", code: "internal", message: "the words may have reached the turn" } };
    default: return undefined;
  }
}
