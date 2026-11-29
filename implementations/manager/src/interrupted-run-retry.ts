/**
 * Whether automatic recovery of a released run tries again, and how long that retry waits.
 * An HTTP 501 stops. An HTTP 429 waits for the time it named, and at most one minute.
 */
import { EpEnvelopeError } from "@cotal-ai/core";
import { ClosedConnectionError, ConnectionError, RequestError, TimeoutError } from "@nats-io/transport-node";
import { recoveryHttpStatus, recoveryRetryAfterSeconds } from "./interrupted-run-recovery.js";

/** A rate-limit answer names its own wait. Recovery never waits longer than one ordinary gap. */
const INTERRUPTED_RUN_RATE_LIMIT_WAIT_MS = 60_000;

/** A connection failure, an unavailable or exhausted reply, or an HTTP 429 is tried again. An HTTP 501 stops. */
export function retryInterruptedRun(error: unknown): boolean {
  const request = error instanceof RequestError ? error : error instanceof Error ? error.cause : undefined;
  if (recoveryHttpStatus(error) === 501) return false;
  return error instanceof TimeoutError || error instanceof ConnectionError || error instanceof ClosedConnectionError
    || (request instanceof RequestError && request.isNoResponders())
    || (error instanceof EpEnvelopeError && (error.code === "unavailable" || error.code === "resource-exhausted"))
    || recoveryHttpStatus(error) === 429;
}

/** How long a retry may sleep before the window ends. A rate-limit answer waits for the time it
 *  named, never longer than one ordinary gap and never past the window. Anything else returns the
 *  time left, so the caller can tell a closed window from a retry. */
export function interruptedRunRetryWaitMs(error: unknown, until: number): number {
  const left = until - Date.now();
  if (left <= 0) return 0;
  if (recoveryHttpStatus(error) !== 429) return left;
  const seconds = recoveryRetryAfterSeconds(error);
  const asked = seconds !== undefined && seconds >= 1
    ? Math.min(seconds * 1000, INTERRUPTED_RUN_RATE_LIMIT_WAIT_MS) : INTERRUPTED_RUN_RATE_LIMIT_WAIT_MS;
  return Math.min(asked, left);
}
