/**
 * The seat's side of held turns (SPEC 13.23.3, proposed): the admission ledger and the readiness check.
 *
 * The Manager hands a turn over with `admit`. The seat holds it in its command lane, where no take
 * reaches it, and records the operation in its ledger under the operation's identity, the caller's
 * principal and lifecycle and `requestId`. `release` reads each attempt the turn names as its `to`:
 * the turn becomes `queued` only when every one is readable, and otherwise ends `refused`. A turn still
 * `held` {@link TURN_HELD_MS} after the seat held it ends `refused`, `not released`. Every end of an
 * admitted turn other than a start cancels its attempts as their `to`.
 *
 * An entry leaves the ledger only once the Manager has said it recorded the outcome (`settled`) and the
 * turn is no longer held, so a release always finds the turn it names.
 */
import {
  ADMISSION_LEDGER_MAX, EpEnvelopeError, TURN_HELD_MS, TURN_NOT_RELEASED, turnAdmissionKey, attachCancel, attemptReadable,
  type AdmissionAnswer, type AdmissionEntry, type AdmissionFrame, type AdmissionIdentity, type AdmittedTurn, type ArtifactsCaller,
  type CommandState, type EpErrorCode,
} from "@cotal-ai/core";
import type { CommandLane } from "./agent-commands.js";

/** How the seat reads and cancels an attempt, as its `to`. */
export interface AttemptAccess {
  /** True when the attempt is readable to this seat now, false when the server refuses the read.
   *  Throws when the read did not complete. */
  readable(attemptId: string): Promise<boolean>;
  /** Cancel the attempt. Idempotent. */
  cancel(attemptId: string): Promise<void>;
}

/** The attempt access of a seat minted with the `artifacts` token, over its own endpoint. */
export function endpointAttemptAccess(ep: ArtifactsCaller): AttemptAccess {
  return { readable: (attemptId) => attemptReadable(ep, attemptId), cancel: (attemptId) => attachCancel(ep, attemptId) };
}

/** Schedules a held turn's end. */
export interface AdmissionClock {
  /** Run `fn` once `ms` have passed, and return what stops it. */
  after(ms: number, fn: () => void): () => void;
}

const processClock: AdmissionClock = {
  after(ms, fn) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

export interface SeatAdmissionOptions {
  readonly lane: Pick<CommandLane, "hold" | "release" | "refuseHeld">;
  /** The seat's process, named in every answer. */
  readonly runtimeId: string;
  readonly attempts: AttemptAccess;
  /** The process clock when absent. */
  readonly clock?: AdmissionClock;
  /** Hears a cancel that failed. That attempt then lapses at its own end. */
  readonly onCancelFailed?: (attemptId: string, error: unknown) => void;
}

/** The seat's admission channel handler. */
export interface SeatAdmission {
  /** Answer one frame from the Manager. Frames are answered in the order they arrive. */
  handle(frame: AdmissionFrame): Promise<AdmissionAnswer>;
  /** How many operations the ledger holds. */
  readonly size: number;
}

/** One ledger entry and what the seat keeps beside it. The text and images are never kept. */
interface Ledgered {
  entry: AdmissionEntry;
  readonly attempts: readonly string[];
  /** Stops the held turn's end while the turn is held. */
  stopEnd?: () => void;
  /** The refusal a release decided, recorded when the lane ends the turn. */
  decided?: AdmissionEntry;
  /** The release in flight, which a repeat shares. */
  checking?: Promise<AdmissionAnswer>;
  /** The Manager recorded the outcome. */
  settled?: true;
}

export function createSeatAdmission(o: SeatAdmissionOptions): SeatAdmission {
  const clock = o.clock ?? processClock;
  const ledger = new Map<string, Ledgered>();
  const answer = (entry: AdmissionEntry | "none"): AdmissionAnswer => ({ runtimeId: o.runtimeId, entry });
  const error = (code: EpErrorCode, message: string): AdmissionAnswer => ({ runtimeId: o.runtimeId, error: { code, message } });
  const idOf = (entry: AdmissionEntry): string | undefined => entry.id;

  function cancelAttempts(attempts: readonly string[]): void {
    for (const attemptId of attempts) o.attempts.cancel(attemptId).catch((e: unknown) => o.onCancelFailed?.(attemptId, e));
  }

  /** The lane ended the turn. A start leaves the entry as it is; every other end records itself and
   *  cancels the attempts. */
  function ended(key: string, l: Ledgered, state: CommandState): void {
    l.stopEnd?.();
    l.stopEnd = undefined;
    if (state.kind === "cancelled") {
      const released = l.entry.state === "queued" && l.entry.released;
      l.entry = { state: "cancelled", id: idOf(l.entry)!, ...(released ? { released: true as const } : {}) };
      cancelAttempts(l.attempts);
    } else if (state.kind === "refused") {
      l.entry = l.decided ?? { state: "refused", code: state.code, message: state.message, id: idOf(l.entry)! };
      cancelAttempts(l.attempts);
    }
    if (l.settled) ledger.delete(key);
  }

  function admit(identity: AdmissionIdentity, turn: AdmittedTurn): AdmissionAnswer {
    const key = turnAdmissionKey(identity);
    const known = ledger.get(key);
    if (known) return answer(known.entry);
    if (ledger.size >= ADMISSION_LEDGER_MAX)
      return error("resource-exhausted", `this seat's admission ledger holds ${ADMISSION_LEDGER_MAX} operations the Manager has not settled`);
    const l: Ledgered = { entry: { state: "refused", code: "internal", message: "not yet held" }, attempts: [...turn.attempts] };
    let id: string;
    try {
      id = o.lane.hold({ text: turn.text, images: turn.images ?? [] }, (state) => ended(key, l, state));
    } catch (e) {
      // The lane's refusal is the seat's own answer, recorded like any outcome.
      const refusal = e instanceof EpEnvelopeError ? e : new EpEnvelopeError("internal", String((e as Error)?.message ?? e));
      l.entry = { state: "refused", code: refusal.code, message: refusal.message };
      ledger.set(key, l);
      return answer(l.entry);
    }
    l.entry = { state: "held", id };
    ledger.set(key, l);
    l.stopEnd = clock.after(TURN_HELD_MS, () => { o.lane.refuseHeld(id, TURN_NOT_RELEASED); });
    return answer(l.entry);
  }

  /** Read every attempt as `to`, then release the turn or end it. A read that did not complete keeps
   *  the turn held and records nothing, so a repeat reads again. */
  async function check(l: Ledgered, id: string): Promise<AdmissionAnswer> {
    let readable: boolean[];
    try {
      readable = await Promise.all(l.attempts.map((attemptId) => o.attempts.readable(attemptId)));
    } catch (e) {
      return error("unavailable", `the seat could not read the turn's attempts, so the turn stays held: ${String((e as Error)?.message ?? e)}`);
    }
    // The turn may have ended while the reads ran: its end at 15 minutes, a cancel or a close.
    if (l.entry.state !== "held") return answer(l.entry);
    const unreadable = l.attempts.filter((_, i) => !readable[i]);
    if (unreadable.length > 0) {
      const message = `the seat cannot read ${unreadable.length} of the turn's ${l.attempts.length} attempts: ${unreadable.join(", ")}`;
      l.decided = { state: "refused", code: "failed-precondition", message, id, unreadable, released: true };
      o.lane.refuseHeld(id, message);
      return answer(l.entry);
    }
    if (!o.lane.release(id)) return answer(l.entry);
    l.stopEnd?.();
    l.stopEnd = undefined;
    l.entry = { state: "queued", id, released: true };
    return answer(l.entry);
  }

  function release(identity: AdmissionIdentity): Promise<AdmissionAnswer> {
    const l = ledger.get(turnAdmissionKey(identity));
    if (!l) return Promise.resolve(answer("none"));
    if (l.entry.state !== "held") return Promise.resolve(answer(l.entry));
    const id = l.entry.id;
    l.checking ??= check(l, id).finally(() => { l.checking = undefined; });
    return l.checking;
  }

  function settled(identity: AdmissionIdentity): AdmissionAnswer {
    const key = turnAdmissionKey(identity);
    const l = ledger.get(key);
    if (!l) return answer("none");
    if (l.entry.state === "held") l.settled = true;
    else ledger.delete(key);
    return answer(l.entry);
  }

  return {
    async handle(frame) {
      switch (frame.op) {
        case "admit": return admit(frame.identity, frame.turn);
        case "release": return release(frame.identity);
        case "ask": return answer(ledger.get(turnAdmissionKey(frame.identity))?.entry ?? "none");
        case "settled": return settled(frame.identity);
        default: return error("unimplemented", `this seat does not know the admission frame ${JSON.stringify((frame as { op?: unknown }).op)}`);
      }
    },
    get size() {
      return ledger.size;
    },
  };
}
