/**
 * The agent-app sign-ins this service is running, each named by a service-minted attempt.
 *
 * A cancel names the attempt it means, so a cancel aimed at a finished attempt never stops a later one. It is answered only
 * after the named attempt has settled, meaning the provider's login process group has ended, and it answers with what
 * happened: `cancelled` when a cancel stopped it, `completed` when it ended on its own, and `not-found` for an attempt this
 * service never started or no longer remembers. A cancel naming an attempt that isn't running stops nothing.
 */
import { randomBytes } from "node:crypto";
import type { CancelResult } from "./protocol.js";

/** How many settled attempts are remembered, so a late cancel still gets a truthful answer. */
const REMEMBERED = 16;

type Outcome = "cancelled" | "completed";

export interface SignInAttempt {
  readonly attempt: string;
  /** Aborted by a cancel naming this attempt. The run kills the provider's process group on it. */
  readonly signal: AbortSignal;
  /** The run calls this when the abort, not the provider, ended the process group. */
  readonly stoppedByCancel: () => void;
  /** The caller calls this once, after the sign-in has ended in any way, so after its process group has ended. */
  readonly settled: () => void;
}

export function createSignInAttempts() {
  const running = new Map<string, { readonly abort: AbortController; readonly ended: Promise<Outcome> }>();
  const finished = new Map<string, Outcome>();
  const remember = (attempt: string, outcome: Outcome) => {
    finished.set(attempt, outcome);
    while (finished.size > REMEMBERED) finished.delete(finished.keys().next().value!);
  };
  return {
    begin(): SignInAttempt {
      const attempt = randomBytes(16).toString("base64url").slice(0, 22);
      const abort = new AbortController();
      let stopped = false;
      let end!: (outcome: Outcome) => void;
      const ended = new Promise<Outcome>(resolve => { end = resolve; });
      running.set(attempt, { abort, ended });
      return {
        attempt,
        signal: abort.signal,
        stoppedByCancel: () => { stopped = true; },
        settled: () => {
          if (running.get(attempt)?.ended !== ended) return;
          const outcome = stopped ? "cancelled" : "completed";
          running.delete(attempt);
          remember(attempt, outcome);
          end(outcome);
        },
      };
    },
    async cancel(attempt: string): Promise<CancelResult> {
      const live = running.get(attempt);
      if (live) {
        live.abort.abort();
        return { outcome: await live.ended, attempt };
      }
      const past = finished.get(attempt);
      return past === undefined ? { outcome: "not-found", attempt } : { outcome: past, attempt };
    },
  };
}
