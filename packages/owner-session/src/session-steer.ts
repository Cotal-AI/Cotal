/**
 * What the session needs to send the owner's words to the agent's harness session (SPEC 13.22
 * `session-steer`, agent cluster revision 18): one key per send, the process it went to, and what a
 * page says about the answer.
 *
 * The agent dispatches a key at most once and keeps its answer at least 15 minutes, on the runtime
 * that took it. So the session repeats a key only for a send whose outcome is not known, only to that
 * same runtime, and only within {@link SESSION_STEER_REPEAT_MS} of the first request. A repeat is
 * always a lookup: it gets the agent's recorded answer, or `not-found` when the agent has none, and
 * never sends the words. It never sends the words under a new key on its own and never falls back to
 * `steer` or `turn`.
 */
import type { SessionSteerOutput } from "@cotal-ai/core/agent-contract";
import { steerKey } from "./steer.js";
import { CallRefused, type ProcessPin } from "./transport.js";

/** The detail kind of a call no responder answered (SPEC 13.3). */
const EP_UNANSWERED = "ai.cotal.ep.unanswered";

/** How long after the first request the session may repeat its key. */
export const SESSION_STEER_REPEAT_MS = 15 * 60_000;
/** The request time every call gives the agent: its 10 s signal bound, one second to answer, and room. */
export const SESSION_STEER_CALL_MS = 15_000;
/** At most this many keys are held at once; the oldest past its repeat window goes first. */
export const SESSION_STEER_KEYS_MAX = 64;

/** What a page shows about one send. */
export type SessionSteerShown = "sent" | "handed-over" | "not-known" | "not-sent";

/** One send as the session followed it. */
export interface SessionSteerItem {
  readonly key: string;
  readonly text: string;
  readonly pin: ProcessPin;
  readonly shown: SessionSteerShown;
  readonly output?: SessionSteerOutput;
  /** Why it was not sent, or why its arrival is not known. */
  readonly reason?: string;
  /** A repeat to check this send got no reply from the agent at all. */
  readonly checkFailed?: true;
  /** A repeat to check this send found that the agent holds no record of it. */
  readonly noRecord?: true;
}

const monotonic = (): number => globalThis.performance.now();

/** The label a page draws for a send (SPEC 13.22 reader rules). */
export function sessionSteerLabel(item: SessionSteerItem): string {
  switch (item.shown) {
    case "sent": return item.output?.changed ? "Sent. The agent's harness changed the message before taking it." : "Sent";
    case "handed-over": return "Handed to the agent, not confirmed yet";
    case "not-known":
      return item.noRecord ? "Not known if it arrived. The agent has no record of it."
        : item.checkFailed ? "Not known if it arrived. The check could not reach the agent." : "Not known if it arrived";
    default: return `Not sent: ${item.reason ?? "the agent refused it"}`;
  }
}

/** What an answer shows: any `ok` state, or a refusal by its outcome. A `deadline-exceeded` and any
 *  other unknown outcome is "not known"; only `not-executed` says the words were not sent. */
export function shownOf(answer: { output: SessionSteerOutput } | { error: unknown }): { shown: SessionSteerShown; reason?: string } {
  if ("output" in answer) return { shown: answer.output.state === "handed-over" ? "handed-over" : "sent" };
  const e = answer.error;
  const reason = e instanceof Error ? e.message : String(e);
  if (e instanceof CallRefused && e.outcome === "not-executed") return { shown: "not-sent", reason };
  return { shown: "not-known", reason };
}

/** Whether a refused lookup got no reply from the agent: no responder, a publish the broker refused,
 *  or no reply within the request's time. A lookup never reaches the agent's stopping or busy checks,
 *  so an `unavailable`, `not-executed` on one is the route's. A refusal the agent sent is not one. */
export function unreached(e: unknown): boolean {
  if (!(e instanceof CallRefused)) return true;
  return e.details?.some((d) => d.kind === EP_UNANSWERED) === true
    || e.code === "deadline-exceeded"
    || (e.code === "unavailable" && e.outcome === "not-executed")
    || (e.code === "permission-denied" && /refused by the broker/i.test(e.message));
}

/** The keys the session made, with where and when each first went. */
export class SessionSteerKeys {
  private readonly keys = new Map<string, { pin: ProcessPin; text: string; tick: number; out: boolean; shown?: SessionSteerShown }>();

  constructor(private readonly now: () => number = monotonic) {}

  /** A new key for `text` to `pin`. */
  fresh(pin: ProcessPin, text: string): string {
    this.drop();
    if (this.keys.size >= SESSION_STEER_KEYS_MAX) throw new Error("too many session steers are still within their repeat window; wait and send again");
    const key = steerKey();
    this.keys.set(key, { pin: { uid: pin.uid, runtimeId: pin.runtimeId }, text, tick: this.now(), out: true });
    return key;
  }

  /** The pin a repeat of `key` must go to. Throws when it may not be repeated: unknown, another text,
   *  past its window, another request under it still out, or an answer already known. */
  again(key: string, text: string): ProcessPin {
    this.drop();
    const k = this.keys.get(key);
    if (!k) throw new Error("this session holds no such session-steer key, or its repeat window has passed; a repeat could be a new send");
    if (k.text !== text) throw new Error("a repeat carries the same text as the first request");
    if (k.out) throw new Error("a request under this key is still out");
    if (k.shown !== "not-known") throw new Error("this send already has its answer; a repeat is offered only while it is not known");
    k.out = true;
    return k.pin;
  }

  /** Whether `key` may be repeated now: its outcome is not known and it is within its window. */
  repeatable(key: string): boolean {
    this.drop();
    const k = this.keys.get(key);
    return k !== undefined && !k.out && k.shown === "not-known";
  }

  /** The request under `key` ended, showing `shown`. */
  done(key: string, shown?: SessionSteerShown): void {
    const k = this.keys.get(key);
    if (!k) return;
    k.out = false;
    if (shown) k.shown = shown;
  }

  /** Forget a key the agent refused before dispatch: it bound nothing. */
  forget(key: string): void {
    this.keys.delete(key);
  }

  private drop(): void {
    const t = this.now();
    for (const [key, k] of this.keys) if (!k.out && t - k.tick >= SESSION_STEER_REPEAT_MS) this.keys.delete(key);
  }
}

/** Send `text` once, or repeat `key` to learn its answer, through `call` pinned to the process the
 *  key first went to. A new send goes to `current`, the process presence shows serving it now. */
export async function sendSessionSteer(
  keys: SessionSteerKeys,
  call: (args: Record<string, unknown>, pin: ProcessPin) => Promise<unknown>,
  text: string,
  current: () => ProcessPin,
  key?: string,
): Promise<SessionSteerItem> {
  const pin = key === undefined ? current() : keys.again(key, text);
  const k = key ?? keys.fresh(pin, text);
  let item: SessionSteerItem;
  try {
    const output = (await call(key === undefined ? { text, key: k } : { text, key: k, lookup: true }, pin)) as SessionSteerOutput;
    item = { key: k, text, pin, output, ...shownOf({ output }) };
  } catch (error) {
    const shown = shownOf({ error });
    if (key !== undefined) {
      // A lookup's refusal says nothing about the first request: it keeps "not known", never "not sent".
      const noRecord = error instanceof CallRefused && error.code === "not-found" && !unreached(error);
      item = { key: k, text, pin, shown: "not-known", ...(shown.reason !== undefined ? { reason: shown.reason } : {}),
        ...(noRecord ? { noRecord: true as const } : unreached(error) ? { checkFailed: true as const } : {}) };
    } else {
      if (shown.shown === "not-sent") keys.forget(k);
      item = { key: k, text, pin, ...shown };
    }
  }
  keys.done(k, item.shown);
  return item;
}
