/**
 * What the session needs to send the owner's words to the agent's harness session (SPEC 13.22
 * `session-steer`, agent cluster revision 17): one key per send, the process it went to, and what a
 * page says about the answer.
 *
 * The agent dispatches a key at most once and keeps its answer at least 15 minutes, on the runtime
 * that took it. So the session repeats a key only to learn a lost answer, only to that same runtime,
 * and only within {@link SESSION_STEER_REPEAT_MS} of the first request. It never sends the words under
 * a new key on its own and never falls back to `steer` or `turn`.
 */
import type { SessionSteerOutput } from "@cotal-ai/core/agent-contract";
import { steerKey } from "./steer.js";
import { CallRefused, type ProcessPin } from "./transport.js";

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
}

const monotonic = (): number => globalThis.performance.now();

/** The label a page draws for a send (SPEC 13.22 reader rules). */
export function sessionSteerLabel(item: SessionSteerItem): string {
  switch (item.shown) {
    case "sent": return item.output?.changed ? "Sent. The agent's harness changed the message before taking it." : "Sent";
    case "handed-over": return "Handed to the agent, not confirmed yet";
    case "not-known": return "Not known if it arrived";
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

/** The keys the session made, with where and when each first went. */
export class SessionSteerKeys {
  private readonly keys = new Map<string, { pin: ProcessPin; text: string; tick: number; out: boolean }>();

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
   *  past its window, or another request under it still out. */
  again(key: string, text: string): ProcessPin {
    this.drop();
    const k = this.keys.get(key);
    if (!k) throw new Error("this session holds no such session-steer key, or its repeat window has passed; a repeat could be a new send");
    if (k.text !== text) throw new Error("a repeat carries the same text as the first request");
    if (k.out) throw new Error("a request under this key is still out");
    k.out = true;
    return k.pin;
  }

  /** The request under `key` ended. */
  done(key: string): void {
    const k = this.keys.get(key);
    if (k) k.out = false;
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
  try {
    const output = (await call({ text, key: k }, pin)) as SessionSteerOutput;
    return { key: k, text, pin, output, ...shownOf({ output }) };
  } catch (error) {
    const shown = shownOf({ error });
    if (shown.shown === "not-sent" && key === undefined) keys.forget(k);
    return { key: k, text, pin, ...shown };
  } finally {
    keys.done(k);
  }
}
