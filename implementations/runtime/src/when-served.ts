/** A step's request to its Manager while nobody serves it, or while the broker is away. */
import { EpEnvelopeError, unansweredRequest, type EpAttributedReply, type ResolvedService } from "@cotal-ai/core";
import { Cancelled, type CancelSignal } from "@cotal-ai/lang";
import type { NatsConnection } from "@nats-io/transport-node";
import { brokerLost, outlasted, watchBreaks } from "./broker-away.js";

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
  now: () => number;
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

/**
 * Make `call`, and make it again while nobody serves it, or when the broker went away under it. `call` has to be a
 * read, or a submission that sends the same content under the same goal id each time: a Manager that had accepted
 * it answers from its record (SPEC 13.6). After an outage a run's own connection can be back some seconds before the
 * serving connection of the Manager that drives it, and the step belongs to that Manager. A cancelled step makes no
 * call and ends as cancelled. A repeat is told how long it may take, so that a describe nobody answers ends with
 * the wait.
 */
export async function whenServed<T extends ResolvedService | EpAttributedReply>(call: (limitMs?: number) => Promise<T>, step: ServedStep): Promise<T> {
  const { nc, signal } = step;
  let returnBy = Date.now() + RETURN_MS;
  const left = () => Math.min(returnBy - Date.now(), step.until === undefined ? Infinity : step.until - step.now());
  const stopIfCancelled = () => { if (signal?.cancelled) throw new Cancelled(signal.reason ?? "cancelled"); };
  watchBreaks(nc);
  for (let limitMs: number | undefined; ; limitMs = Math.max(1, left())) {
    stopIfCancelled();
    try {
      const answer = await call(limitMs);
      if (!unable(answer) || !await outlasted(nc)) return answer;
      returnBy = Date.now() + RETURN_MS;
    } catch (err) {
      const nobody = unserved(err) && (step.host === undefined || step.host === step.own);
      if (!nobody && !brokerLost(err)) throw err;
      if (nobody) stopIfCancelled();
      if (step.until !== undefined && step.now() >= step.until) throw err;
      if (await outlasted(nc)) returnBy = Date.now() + RETURN_MS;
      else if (!nobody || Date.now() >= returnBy) throw err;
      if (await step.accepted() !== undefined) throw err;
    }
  }
}
