/** A step's request to its Manager while nobody serves it. */
import { EpEnvelopeError, unansweredRequest } from "@cotal-ai/core";
import { Cancelled, type CancelSignal } from "@cotal-ai/lang";
import { delay } from "./delay.js";

/** How long a step goes on asking. A Manager dials a closed serving connection again after 1, 5 and 30 seconds
 *  and ends when the last try fails, so one that comes back does so in this time. */
const RETURN_MS = 60_000;
const ASK_AGAIN_MS = 1_000;

export interface ServedStep {
  /** The Manager instance that drives the run. */
  own: string;
  /** The instance a pinned call names. Silence from another one is a fact about that host and is thrown at once. */
  host?: string;
  /** The status of the step's goal. With one on record there is nothing to submit, and the caller reads it. */
  accepted: () => Promise<unknown>;
  signal?: CancelSignal;
  /** The step's own deadline on the clock `now` reads, where it has one before it is submitted. */
  until?: number;
  now: () => number;
}

/** Whether nobody received the request, so nothing ran (SPEC 13.3), or nobody answered a describe, which only reads. */
function unserved(err: unknown): boolean {
  return err instanceof EpEnvelopeError && unansweredRequest(err)
    && (err.outcome === "not-executed" || (err.details ?? []).some((d) => (d as { command?: unknown }).command === "describe"));
}

/**
 * Make `call`, and make it again while nobody serves it. No attempt before had an effect, so each repeat is a
 * first one. After a broker outage a run's own connection can be back some seconds before the serving connection
 * of the Manager that drives it, and the step belongs to that Manager. A cancelled step makes no call and ends as
 * cancelled. A repeat is told how long it may take, so that a describe nobody answers ends with the wait.
 */
export async function whenServed<T>(call: (limitMs?: number) => Promise<T>, step: ServedStep): Promise<T> {
  const returnBy = Date.now() + RETURN_MS;
  const left = () => Math.min(returnBy - Date.now(), step.until === undefined ? Infinity : step.until - step.now());
  const stopIfCancelled = () => { if (step.signal?.cancelled) throw new Cancelled(step.signal.reason ?? "cancelled"); };
  for (let limitMs: number | undefined; ; limitMs = Math.max(1, left())) {
    stopIfCancelled();
    try {
      return await call(limitMs);
    } catch (err) {
      if (!unserved(err)) throw err;
      stopIfCancelled();
      if ((step.host !== undefined && step.host !== step.own) || left() <= ASK_AGAIN_MS || await step.accepted() !== undefined) throw err;
    }
    await delay(ASK_AGAIN_MS);
  }
}
