/**
 * A broker publish violation arrives on the CONNECTION, asynchronously, while
 * `nc.publish` itself returns normally. Watching `nc.status()` for OUR subject
 * is how a caller tells a missing GRANT from a missing RESPONDER: the two need
 * opposite responses, and a deadline that reads as "that endpoint isn't there"
 * is the wrong one.
 *
 * REGISTER THE WATCH BEFORE THE PUBLISH IT IS WATCHING. `nc.status()` registers
 * its listener at CALL time, so one created after `nc.publish` cannot see a
 * violation dispatched in between, and that dropped event is indistinguishable
 * from the silence this watch exists to eliminate.
 *
 * RELEASE IS `stop()`, NOT `return()`. The stream is a `QueuedIterator` parked
 * on an internal signal await, so a queued `return()` does not run until the
 * NEXT status event — which on a healthy connection may never come, leaking one
 * listener per call. `status()` is typed as a bare `AsyncIterable`, so `stop`
 * is reached structurally and its absence fails loud HERE rather than leaking
 * quietly.
 *
 * Watch only for OUR subject. The connection is shared, and another component's
 * denial or an unrelated transport error must not fail this call.
 *
 * `closed` rejects when the connection closes while the watch is open. A caller
 * whose only deadline is a subscription's own `timeout` races it: nats-core
 * cancels that timer and closes the subscription without calling back, so the
 * wait would otherwise never settle (#7370).
 */
import type { NatsConnection, PermissionViolationError } from "@nats-io/nats-core";
import { EpEnvelopeError } from "./endpoint-envelope.js";

/** Whether `e` is the NATS client's permission violation. Read by name: the client ships an ES module and a
 *  CommonJS build with a class each, and a caller may hand core a connection made with either one. */
export function isPermissionViolation(e: unknown): e is PermissionViolationError {
  return e instanceof Error && e.name === "PermissionViolationError";
}

/** Only a typed publish violation proves the broker did not store the message.
 * A subscription violation can come from the acknowledgment inbox after a successful publish.
 * A permission-shaped string has no operation and cannot distinguish these outcomes. */
export function isPublishPermissionDenied(e: unknown): boolean {
  return publishViolation(e) !== undefined;
}

/** The typed publish violation behind `e`, itself or its `cause`; the same proof as
 *  {@link isPublishPermissionDenied}, for a caller that also needs the denied subject. */
export function publishViolation(e: unknown): PermissionViolationError | undefined {
  const cause = (e as { cause?: unknown } | null)?.cause;
  const typed = isPermissionViolation(e) ? e : isPermissionViolation(cause) ? cause : undefined;
  return typed?.operation === "publish" ? typed : undefined;
}

/** What a broker refusal can mean, for every refusal message (SPEC 13.2). The broker fixes a
 *  connection's permissions when it authenticates, so a grant made later reaches only a new
 *  connection: a refusal must not tell a caller that was just granted that it holds no grant. */
export const BROKER_REFUSAL_CAUSE = "either no grant covers it, or it was granted after this connection authenticated, which still has its earlier permissions: reconnect and retry (SPEC 13.2)";

export type StatusStream = {
  [Symbol.asyncIterator](): AsyncIterator<{ type: string; error?: unknown }>;
  stop(err?: Error): void;
};

export function openPublishDenialWatch(
  nc: NatsConnection,
  subject: string,
  refusal: (err: PermissionViolationError) => Error,
  what: string,
): { denied: Promise<never>; closed: Promise<never>; release(): void } {
  const statusStream = nc.status() as StatusStream;
  if (typeof statusStream?.stop !== "function")
    throw new EpEnvelopeError("unavailable", `the NATS connection's status() stream does not expose stop(); the ${what} permission watch cannot be released and would leak a listener per call`);
  const statusIter = statusStream[Symbol.asyncIterator]();
  let onClose!: (err: Error) => void;
  const closed = new Promise<never>((_, reject) => { onClose = reject; });
  closed.catch(() => { /* only a caller that races it observes the close */ });
  const denied = new Promise<never>((_, reject) => {
    void (async () => {
      // Driven by hand rather than `for await` so `release` can CLOSE it: `nc.status()`
      // is connection-lived, and a `for await` parks on the next event and outlives the
      // call, leaking one listener per request.
      for (;;) {
        const { value: s, done } = await statusIter.next();
        if (done === true || s === undefined) return;
        if (s.type === "close") {
          onClose(new Error(`connection closed before the ${what} was answered`));
          return;
        }
        if (s.type !== "error") continue;
        if (isPermissionViolation(s.error) && s.error.subject === subject) {
          reject(refusal(s.error));
          return;
        }
      }
    })().catch(() => { /* the status stream ending is not this call's failure; the deadline still governs */ });
  });
  return {
    denied,
    closed,
    release() {
      statusStream.stop();
      void statusIter.return?.(undefined);
    },
  };
}
