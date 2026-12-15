/** The owner's record of the calls its logic made through a port: one record per admitted call that
 *  returns a promise, from admission until it settles, each settled once. A retired port's open calls
 *  drain: each answers its own caller when its reply comes, or, when the retirement gave a deadline,
 *  is answered as unknown at that deadline, and the reply that comes after it is dropped. */
import { randomUUID } from "node:crypto";
import { EpEnvelopeError } from "@cotal-ai/core";

interface Call {
  /** One occurrence of one admitted call, never reused. */
  nonce: string;
  use: string;
  settled: boolean;
  settle: (outcome: { value: unknown } | { error: unknown }) => void;
}

interface Generation {
  calls: Map<string, Call>;
  retired: boolean;
  drained?: Promise<void>;
  markDrained?: () => void;
}

export class OwnerCalls {
  private readonly generations = new Map<number, Generation>();

  private generation(n: number): Generation {
    let g = this.generations.get(n);
    if (!g) this.generations.set(n, (g = { calls: new Map(), retired: false }));
    return g;
  }

  /** Track the promise an admitted call of generation `n` returned. The caller gets the returned
   *  promise, which settles once: with the call's own answer, or with the unknown a deadline gave. */
  track(n: number, use: string, started: Promise<unknown>): Promise<unknown> {
    const g = this.generation(n);
    return new Promise((resolve, reject) => {
      const call: Call = {
        nonce: randomUUID(),
        use,
        settled: false,
        settle: (outcome) => {
          if (call.settled) return;
          call.settled = true;
          g.calls.delete(call.nonce);
          if ("value" in outcome) resolve(outcome.value);
          else reject(outcome.error);
          this.checkDrained(g);
        },
      };
      g.calls.set(call.nonce, call);
      started.then((value) => call.settle({ value }), (error: unknown) => call.settle({ error }));
    });
  }

  /** Calls of generation `n` admitted and not yet settled. */
  open(n: number): number {
    return this.generations.get(n)?.calls.size ?? 0;
  }

  /** Generation `n` admits no new call. With `drainMs`, each call still open after it is answered as
   *  unknown: whether it ran is not known to its caller, and the reply that comes later is dropped. */
  retire(n: number, drainMs?: number): void {
    const g = this.generation(n);
    g.retired = true;
    if (drainMs !== undefined) {
      const timer = setTimeout(() => {
        for (const call of [...g.calls.values()])
          call.settle({ error: new EpEnvelopeError("unavailable", `${call.use} was still open when this agent's logic was replaced; whether it ran is unknown`, undefined, "unknown") });
      }, drainMs);
      timer.unref?.();
    }
    this.checkDrained(g);
  }

  /** Resolves once generation `n` is retired and has no open call. */
  drained(n: number): Promise<void> {
    const g = this.generation(n);
    g.drained ??= new Promise<void>((resolve) => { g.markDrained = resolve; });
    this.checkDrained(g);
    return g.drained;
  }

  private checkDrained(g: Generation): void {
    if (g.retired && g.calls.size === 0) g.markDrained?.();
  }
}
