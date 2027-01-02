/** A step's request to its Manager while nobody serves it, or while the broker is away. */
import { AGAIN_MS, brokerLost, EpEnvelopeError, outlasted, unansweredRequest, watchBreaks, type EpAttributedReply, type ResolvedService } from "@cotal-ai/core";
import { Cancelled, type CancelSignal } from "@cotal-ai/lang";
import type { NatsConnection } from "@nats-io/transport-node";
import { delay } from "./delay.js";

/** How long a step goes on asking. A Manager dials a closed serving connection again after 1, 5 and 30 seconds
 *  and ends when the last try fails, so one that comes back does so in this time. */
const RETURN_MS = 60_000;

export interface ServedStep {
  nc: NatsConnection;
  /** The Manager instance that drives the run. */
  own: string;
  /** The instance a pinned call names. Silence from another one is a fact about that host, so it is not waited for. */
  host?: string;
  /** The status of the step's goal. With one on record there is nothing to submit, and the caller reads it. */
  accepted: () => Promise<unknown>;
  signal?: CancelSignal;
  /** The step's own deadline on the clock `now` reads, where it has one before it is submitted. */
  until?: number;
  /** The step must follow an already accepted action rather than retransmit during recovery. */
  stopOnAccepted?: boolean;
  /** Retry a positively unexecuted unavailable authority check within the original deadline. */
  retryUnavailable?: boolean;
  /** Until when to ask again after a Manager answered `unavailable` and that nothing ran, as while it is still taking over
   *  the agent. Silence is not such an answer. */
  refusedUntil?: number;
  now: () => number;
}

/** The step's own deadline came while its request was not served. Its pause ends at that instant and decides the outcome. */
export class StepDue extends Error {
  constructor(answer = "") { super(`the step's deadline came before its Manager served the request${answer && `: ${answer}`}`); }
}

/** Whether nobody received the request, so nothing ran (SPEC 13.3), or nobody answered a describe, which only reads. */
function unserved(err: unknown): boolean {
  return err instanceof EpEnvelopeError && unansweredRequest(err)
    && (err.outcome === "not-executed" || (err.details ?? []).some((d) => (d as { command?: unknown }).command === "describe"));
}

/** Whether a Manager refused because it could not do its own work, as when its requests to the broker got no answer. */
function unable(answer: ResolvedService | EpAttributedReply): boolean {
  return "reply" in answer && !answer.reply.ok && ["internal", "unavailable"].includes(answer.reply.error.code);
}

/** Whether a failed request certainly had no effect: nobody received it, or the refusal says so. A refusal without an
 *  outcome leaves it open (SPEC 13.3). */
function notExecuted(answer: ResolvedService | EpAttributedReply | undefined, err: unknown): boolean {
  return answer === undefined ? unserved(err) : "reply" in answer && answer.reply.error?.outcome === "not-executed";
}

/**
 * Make `call`, and make it again while nobody serves it, or when the broker went away under it. `call` has to be a
 * read, or a submission that sends the same content under the same goal id each time: a Manager that had accepted
 * it answers from its record (SPEC 13.6). After an outage a run's own connection can be back some seconds before the
 * serving connection of the Manager that drives it, and the step belongs to that Manager. A repeat is told how long
 * it may take, so that a describe nobody answers ends with the wait.
 *
 * Each repeat comes after another look at the step. One whose deadline passes instead raises `StepDue`, and a failure
 * that is not repeated and came before the deadline is raised as it is. A cancelled step makes no call and ends as
 * cancelled, also after its deadline, once it is known that no request of it was carried out: the caller withdraws
 * one that was.
 */
export async function whenServed<T extends ResolvedService | EpAttributedReply>(call: (limitMs?: number) => Promise<T>, step: ServedStep): Promise<T> {
  const { nc, signal, until } = step;
  let returnBy = Date.now() + RETURN_MS;
  /** Whether a request of the step was found on record. */
  let landed = false;
  /** What is left until the step's own deadline. */
  const rest = () => until === undefined ? Infinity : until - step.now();
  const stopIfCancelled = () => { if (signal?.cancelled) throw new Cancelled(signal.reason ?? "cancelled"); };
  watchBreaks(nc);
  let backoff = 100;
  for (let limitMs: number | undefined; ; limitMs = Math.max(1, Math.min(returnBy - Date.now(), rest()))) {
    stopIfCancelled();
    if (step.retryUnavailable && rest() <= 0) throw new StepDue();
    let answer: T | undefined, error: unknown;
    try {
      answer = await call(limitMs);
      if (!unable(answer)) return answer;
    } catch (err) {
      error = err;
    }
    const refusal = answer && "reply" in answer ? answer.reply.error : error;
    if ((step.retryUnavailable || answer !== undefined && step.refusedUntil !== undefined) && typeof refusal === "object" && refusal !== null &&
        "code" in refusal && refusal.code === "unavailable" && "outcome" in refusal && refusal.outcome === "not-executed") {
      const left = step.retryUnavailable ? rest() : step.refusedUntil! - step.now();
      if (left <= 0) throw new StepDue(answer && "reply" in answer ? answer.reply.error?.message : undefined);
      await delay(Math.min(backoff, left));
      backoff = Math.min(1_000, backoff * 2);
      continue;
    }
    /** Whether it is known that no request of the step was carried out. */
    let none = !landed && notExecuted(answer, error);
    const due = () => { if (none) stopIfCancelled(); return new StepDue(); };
    const nobody = unserved(error) && (step.host === undefined || step.host === step.own);
    if (answer === undefined && !nobody && !brokerLost(error)) throw error;
    const late = rest() <= 0;
    // Nobody had the request and there is no time for another one, so the reason does not matter.
    if (nobody && late) throw due();
    // A cancelled step ends at once only where nothing of it ran. One on record has to be read, which needs the broker.
    const unrun = nobody && none;
    const outage = await outlasted(nc, () => rest() <= 0 || unrun && signal?.cancelled === true);
    if (unrun) stopIfCancelled();
    if (outage) returnBy = Date.now() + RETURN_MS;
    else if (answer !== undefined) return answer;
    else if (!nobody || Date.now() >= returnBy) throw late ? due() : error;
    // The request is to be made again. Past the deadline the broker may still be away, so nothing is read there.
    if (rest() > 0) {
      landed = await step.accepted() !== undefined;
      none = !landed;
      // A Manager that refused a request on record is asked again, unless the step is cancelled: then its caller withdraws it.
      if (landed && (step.stopOnAccepted || answer === undefined || signal?.cancelled))
        throw error ?? new Error("the step's request is already on record");
      stopIfCancelled();
    }
    // A repeat needs a second of its own. With less the step waits for its deadline.
    if (rest() <= AGAIN_MS) {
      await delay(Math.max(0, rest()));
      throw due();
    }
  }
}
