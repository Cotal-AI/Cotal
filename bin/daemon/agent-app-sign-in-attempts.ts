/**
 * The agent-app changes this worker is running (a sign-in, an update, a removal, a chat setup), each named by a service-minted
 * attempt. Each worker of the service keeps its own: it remembers only the attempts it ran, and a worker that replaces another
 * starts with none.
 *
 * A cancel names the attempt it means, so a cancel aimed at a finished attempt never stops a later one. It is answered only
 * after the named attempt has settled, meaning its request has ended: the process it runs, if one started, has exited,
 * and the change it held is released. It answers with what happened: `cancelled` when a cancel stopped it, `completed` when it
 * ended on its own, and `not-found` for an attempt this worker never started or does not remember.
 * A cancel naming an attempt that isn't running stops nothing.
 */
import { randomBytes } from "node:crypto";
import type { CancelResult } from "./protocol.js";
import type { WorkerConnection } from "./worker-protocol.js";

/** A sign-in ends with the request that asked for it, and so does a look at a sign-out: nobody would see its page or its answer. Every
 *  other change goes on without it. */
export function watchSignInDisconnect(disconnect: WorkerConnection["disconnect"], cancel: () => Promise<unknown>): (() => void) | undefined {
  if (!disconnect) return;
  const onClose = () => { void cancel().catch(() => {}); };
  if (disconnect.closed()) { onClose(); return; }
  return disconnect.watch(onClose);
}

/** How many settled attempts this worker remembers, so a late cancel it answers still gets a truthful answer. */
const REMEMBERED = 16;

type Outcome = "cancelled" | "completed";

export interface SignInAttempt {
  readonly attempt: string;
  /** Aborted by a cancel naming this attempt. If the run has not seen its process exit by then, it kills that process:
   *  its whole process group on Linux and macOS; on Windows it starts `taskkill /T /F` on the process tree and does not
   *  wait for it, or, when SystemRoot is unset, kills only the process itself. If it has, it signals nothing. */
  readonly signal: AbortSignal;
  /** The change calls this when the abort, not its process, ended it: the abort came before the process started, or it was the
   *  first thing to stop the process, before the time limit, and that then ended with anything but exit code 0. */
  readonly stoppedByCancel: () => void;
  /** The caller calls this once, after the change has ended in any way: after its process, if one started, has exited
   *  and, when nothing stopped it before its output closed, closed its output, and after the change it held is released. */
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
