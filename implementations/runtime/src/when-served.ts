/** A step's request to its Manager while nobody serves it, or while the broker is away. */
import { EpEnvelopeError, unansweredRequest, type EpAttributedReply, type ResolvedService } from "@cotal-ai/core";
import { Cancelled, type CancelSignal } from "@cotal-ai/lang";
import type { NatsConnection } from "@nats-io/transport-node";
import { AGAIN_MS, brokerLost, outlasted, watchBreaks } from "./broker-away.js";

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

/** The step's own deadline came while its request was not served. Its pause ends at that instant and decides the outcome. */
export class StepDue extends Error {
  constructor() { super("the step's deadline came before its Manager served the request"); }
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
 * serving connection of the Manager that drives it, and the step belongs to that Manager. A repeat is told how long
 * it may take, so that a describe nobody answers ends with the wait.
 *
 * Each repeat comes after another look at the step. A due one raises `StepDue`. A cancelled one makes no call and
 * ends as cancelled, once it is known that no request of it was carried out: the caller withdraws one that was.
 */
export async function whenServed<T extends ResolvedService | EpAttributedReply>(call: (limitMs?: number) => Promise<T>, step: ServedStep): Promise<T> {
  const { nc, signal, until } = step;
  let returnBy = Date.now() + RETURN_MS;
  const left = () => Math.min(returnBy - Date.now(), until === undefined ? Infinity : until - step.now());
  // A repeat needs a second of its own.
  const due = () => until !== undefined && until - step.now() <= AGAIN_MS;
  const stopIfCancelled = () => { if (signal?.cancelled) throw new Cancelled(signal.reason ?? "cancelled"); };
  watchBreaks(nc);
  for (let limitMs: number | undefined; ; limitMs = Math.max(1, left())) {
    stopIfCancelled();
    if (limitMs !== undefined && due()) throw new StepDue();
    let answer: T | undefined, error: unknown;
    try {
      answer = await call(limitMs);
      if (!unable(answer)) return answer;
    } catch (err) {
      error = err;
    }
    const nobody = unserved(error) && (step.host === undefined || step.host === step.own);
    if (answer === undefined && !nobody && !brokerLost(error)) throw error;
    const outage = await outlasted(nc, () => due() || nobody && signal?.cancelled === true);
    if (nobody) stopIfCancelled();
    if (outage) returnBy = Date.now() + RETURN_MS;
    else if (answer !== undefined) return answer;
    else if (!due() && (!nobody || Date.now() >= returnBy)) throw error;
    if (answer === undefined && !due() && await step.accepted() !== undefined) throw error;
  }
}
