/**
 * Steer for the Codex agent (SPEC 13.22): an owner's words handed to the turn Codex is running,
 * through `turn/steer` with Codex's own guard, `expectedTurnId`.
 *
 * The run a steer names is the one the event plane displays, so the map from a displayed run to
 * Codex's turn is the event binding's: the run open now and the `turn_id` of the `task_started`
 * that opened it. Without an event plane no run is displayed and there is nothing to name, so steer
 * is unsupported then.
 *
 * What Codex answers, from codex-rs at rust-v0.170.0 (`turn_processor.rs` `turn_steer_inner`,
 * `session/turn_input.rs` `steer` and `steer_input`):
 * - Success carries `{ turnId }` and is sent only after `steer_input` pushed the words into the
 *   active turn's pending input under the lock that checked `expectedTurnId`. A request with no
 *   thread settings, as this one is, has nothing to apply after the push, so nothing fails there.
 * - Every `-32600` (invalid request) and `-32602` (input too large) answer comes from a check made
 *   before that push: the thread is not loaded, direct input is not allowed, `expectedTurnId` is
 *   empty or is not the active turn, no turn is active, the turn is a review or a compaction, the
 *   input is empty or over the limit, or the server is draining. Nothing was enqueued.
 * - `-32603` (internal) can come after the push, when the session's reply channel closes, so it and
 *   every other answer, a timeout and a closed child leave the outcome unknown.
 */
import { SteerRefused, type DisplayedRun, type SteerDispatcher } from "@cotal-ai/connector-core";
import { AppServerRpcError, type AppServerDriver } from "./app-server.js";

/** The JSON-RPC codes Codex answers `turn/steer` with only before the words reach the turn. */
const NOT_ENQUEUED = new Set([-32600, -32602]);

/** The native turn a displayed run names, on the thread the event plane displays. */
export interface CodexSteerTarget {
  readonly threadId: string;
  readonly runId: string;
  readonly turnId: string;
}

/** What the steer dispatcher reads. Each getter is read at each call, because the driver and the
 *  event binding are built after the agent that owns the dispatcher, and a restart replaces both. */
export interface CodexSteerHost {
  /** The driver Codex runs under, with the thread it runs now. */
  readonly driver: () => Pick<AppServerDriver, "thread" | "steerTurn" | "activeBuild">;
  /** The run the event plane displays as open, with the turn that opened it. */
  readonly openRun: () => CodexSteerTarget | undefined;
  /** Whether this seat publishes its activity, so a run is displayed at all. */
  readonly armed: boolean;
}

/** Codex's `steer`. On a seat that publishes no activity it names that as its `unsupported` cause. */
export function codexSteer(host: CodexSteerHost): SteerDispatcher<CodexSteerTarget> {
  const measured = () => host.armed && host.driver().activeBuild === "0.172.0";
  return {
    get as() { return measured() ? "user" as const : undefined; },
    get reach() { return measured() ? "next-request" as const : undefined; },
    unsupported: () => (host.armed ? undefined : "this Codex seat publishes no activity, so no run is displayed for a steer to name"),
    steerTarget(run: DisplayedRun): CodexSteerTarget {
      const open = host.openRun();
      if (!open) throw new SteerRefused("no run is open");
      if (open.threadId !== run.threadId || open.runId !== run.runId) throw new SteerRefused("the run open now is another one");
      if (host.driver().thread !== open.threadId) throw new SteerRefused("Codex runs another thread now");
      return open;
    },
    async steer(target, { text }): Promise<void> {
      const driver = host.driver();
      // Check the thread again at handover. The expected turn ID guards a restart on the same thread.
      if (driver.thread !== target.threadId) throw new SteerRefused("Codex runs another thread now");
      let turnId: string | undefined;
      try {
        turnId = await driver.steerTurn(target.turnId, text, target.threadId);
      } catch (e) {
        if (e instanceof AppServerRpcError && e.code !== undefined && NOT_ENQUEUED.has(e.code)) throw new SteerRefused(e.message);
        throw e;
      }
      // Codex names the turn it put the words in. Another one is not the guard this relies on.
      if (turnId !== target.turnId) throw new Error(`Codex answered for turn ${String(turnId)}, not ${target.turnId}`);
    },
  };
}
