// The pause between two tries of a session's first join.
import type { EventEmitter } from "node:events";
import { isAuthRejection, retryAfterMs, signInRetryMs } from "@cotal-ai/core";

/** A refused sign-in keeps the ordinary pace this long: a host waits 15 seconds for the first join, and
 *  a grant that is written while the session starts must still count within that time. */
const REFUSED_AT_FULL_PACE_MS = 15_000;

/** What the pause reads from its session: whether it joined, and its `connection` and `stopping` events. */
type StartingSession = EventEmitter & { readonly connected: boolean };

/** Returns the pause after a failed try, which ends early when the session stops or joins another way.
 *
 *  A mesh that does not answer is tried every `retryMs`. A sign-in that was refused (`signedIn`: this
 *  session signs in as a user or an agent) rarely changes within seconds, and each try starts a sign-in
 *  command and draws on the owner's budget. So a run of refusals slows down to the waits of a refused
 *  renewal. A wait that the sign-in service names is kept.
 *
 *  `joined` says that the try had joined and a later step failed. That the session is connected is then
 *  no reason to go on at once: the next try would fail in the same turn of the event loop, without end. */
export function startRetryPause(session: StartingSession, retryMs: number, signedIn: boolean, log: (line: string) => void): (diagnosis: string, error: Error, joined?: boolean) => Promise<void> {
  let refusedSinceMs: number | undefined;
  let slowed = 0;
  const waitMs = (error: Error): number => {
    const named = retryAfterMs(error);
    if (named > 0) return named;
    if (!signedIn || !(isAuthRejection(error) || error.message.startsWith("agent-bearer: exchange refused:"))) return retryMs;
    refusedSinceMs ??= Date.now();
    return Date.now() - refusedSinceMs < REFUSED_AT_FULL_PACE_MS ? retryMs : Math.max(retryMs, signInRetryMs(slowed++, refusedSinceMs));
  };
  return (diagnosis, error, joined = false) => {
    const ms = Math.round(waitMs(error));
    log(`${diagnosis}; retrying in ${ms}ms`);
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        session.off("connection", onConnection);
        session.off("stopping", done);
        resolve();
      };
      const onConnection = (edge: { connected: boolean }): void => { if (edge.connected) done(); };
      const timer = setTimeout(done, ms);
      session.on("connection", onConnection);
      session.on("stopping", done);
      if (session.connected && !joined) done();
    });
  };
}
