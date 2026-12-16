/**
 * The seat's session binding: which native session the running agent is bound to, and the epoch of
 * that binding (SPEC 13.22, `session-resume`). This module is the one writer of `{ sessionId, epoch }`
 * for a runtime. Everything else that names the seat's session (the Manager's launch pin, the
 * `continuity: exact` assignment, the connector's session-state file) is a derived copy and moves
 * only on a binding with a higher epoch.
 *
 * The epoch starts at 0 when the runtime starts and grows by 1 each time the connector observes the
 * harness bind another session, whether through `session-resume` or a resume the person typed at the
 * seat's own terminal. It is never reused within a runtime, so it orders bindings only together
 * with the runtime id.
 *
 * One swap is open at a time. It opens only while the agent is idle and closes when the connector
 * observes which session the harness holds. A bind the connector observes while a swap is open moves
 * the binding at once; the swap then settles on what the harness holds.
 */
import type { NativeRefusalCode } from "@cotal-ai/core";

export interface SessionBindingState {
  readonly sessionId: string;
  readonly epoch: number;
}

/** An open swap, as `begin` hands it out. The connector passes it back to `settle`. */
export interface SessionSwap {
  readonly target: string;
  readonly from: SessionBindingState;
}

export type SwapAdmission =
  | { readonly ok: true; readonly swap: SessionSwap }
  | { readonly ok: false; readonly code: NativeRefusalCode; readonly reason: string };

export type SwapOutcome =
  | { readonly status: "applied"; readonly binding: SessionBindingState }
  | { readonly status: "refused"; readonly code: NativeRefusalCode; readonly reason: string; readonly binding: SessionBindingState };

const sessionIdOf = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${what}: a session id is a non-empty string`);
  return value;
};

/** The binding of one runtime. */
export class SessionBinding {
  private state: SessionBindingState;
  private open: SessionSwap | undefined;
  private readonly followers = new Set<(binding: SessionBindingState) => void>();

  constructor(sessionId: string) {
    this.state = Object.freeze({ sessionId: sessionIdOf(sessionId, "the starting session"), epoch: 0 });
  }

  get current(): SessionBindingState {
    return this.state;
  }

  /** True while a swap is open: the queue takes nothing until it closes. */
  get swapping(): boolean {
    return this.open !== undefined;
  }

  /** Call `listener` with each new binding. Answers the call that stops it. */
  follow(listener: (binding: SessionBindingState) => void): () => void {
    this.followers.add(listener);
    return () => { this.followers.delete(listener); };
  }

  /** Admit a swap to `target`. `busy` is the caller-safe reason the agent is busy now (a running
   *  turn, a taken or started item or command, an open prompt), or undefined while it is idle. */
  begin(target: string, busy: string | undefined): SwapAdmission {
    sessionIdOf(target, "the session to resume");
    if (busy !== undefined) return { ok: false, code: "failed-precondition", reason: `the agent is busy: ${busy}` };
    if (this.open) return { ok: false, code: "unavailable", reason: "another session swap is still with the harness" };
    if (target === this.state.sessionId) return { ok: false, code: "failed-precondition", reason: "that session is the one bound now" };
    this.open = Object.freeze({ target, from: this.state });
    return { ok: true, swap: this.open };
  }

  /** The connector observed which session the harness holds after `swap`. A swap settled twice,
   *  or one that is not the open swap, is stale: it moves nothing and is refused. Otherwise the binding follows
   *  what the harness holds: `applied` when that is the target, `refused` when the harness kept the
   *  earlier session or another resume bound a third one meanwhile. */
  settle(swap: SessionSwap, held: string): SwapOutcome {
    sessionIdOf(held, "the session the harness holds");
    if (swap !== this.open)
      return { status: "refused", code: "failed-precondition", reason: "this swap is not the open one", binding: this.state };
    this.open = undefined;
    this.observe(held);
    if (held === swap.target) return { status: "applied", binding: this.state };
    const reason = held === swap.from.sessionId ? "the harness kept the session it held" : "another resume bound the agent while this one was with the harness";
    return { status: "refused", code: "failed-precondition", reason, binding: this.state };
  }

  /** The connector observed the harness bind `sessionId`, through a swap or a resume typed at the
   *  seat's own terminal. Another session moves the epoch up by one and tells every follower. */
  observe(sessionId: string): SessionBindingState {
    sessionIdOf(sessionId, "the observed session");
    if (sessionId === this.state.sessionId) return this.state;
    this.state = Object.freeze({ sessionId, epoch: this.state.epoch + 1 });
    for (const f of this.followers) f(this.state);
    return this.state;
  }
}

/** A derived copy of a runtime's binding. It takes a binding only when the epoch is above the one it
 *  holds, so a late or replayed binding never moves it back. */
export class DerivedBinding {
  private held: SessionBindingState | undefined;

  constructor(initial?: SessionBindingState) {
    this.held = initial;
  }

  get current(): SessionBindingState | undefined {
    return this.held;
  }

  /** Take `offered` when it is newer. Answers whether it was taken. */
  accept(offered: SessionBindingState): boolean {
    if (!Number.isSafeInteger(offered.epoch) || offered.epoch < 0) return false;
    if (this.held && offered.epoch <= this.held.epoch) return false;
    this.held = Object.freeze({ sessionId: sessionIdOf(offered.sessionId, "the offered binding"), epoch: offered.epoch });
    return true;
  }
}
