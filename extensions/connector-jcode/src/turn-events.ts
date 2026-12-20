/**
 * How a Jcode seat follows its session's turns from the Harness events: busy and idle, an error frame
 * of a turn the TUI owns, and the end of every turn.
 */
import { HarnessError, type AnyApiEvent, type ApiEvent, type JcodeClient } from "@1jehuang/jcode-sdk";
import { jcodeTurnCondition } from "./host-support.js";
import { settleNative } from "./turn-ledgers.js";
import type { HostTurnDeps, HostTurnState } from "./host-turns.js";

/** `turn_done` as Jcode's bridge sends it. SDK 1.1.0 declares only `session_id`; from 1.6.0 Jcode adds
 *  `success` and `stop_reason`, and every served release adds `pending_soft_interrupts` when some are
 *  still queued. */
type TurnDone = { session_id: string; success?: boolean; stop_reason?: unknown; pending_soft_interrupts?: number };

export function watchTurnEvents(
  connected: JcodeClient,
  hostState: HostTurnState,
  deps: Pick<HostTurnDeps, "agent" | "closeEventRun" | "relayTurnCondition" | "finishHostIdleTurn" | "publishInboundHealth">,
): void {
  const { agent, closeEventRun, relayTurnCondition, finishHostIdleTurn, publishInboundHealth } = deps;
  let tuiTurnError: { sessionId: string; error: Error } | undefined;
  // Any stop Jcode reported for the native turn, whatever its reason: such a turn did not end cleanly.
  let nativeStop: { sessionId: string; reason: string } | undefined;
  const busy = (): void => {
    const started = !hostState.turnActive;
    hostState.turnActive = true;
    hostState.nativeTurn = true;
    if (started && !hostState.driving) relayTurnCondition(null);
    publishInboundHealth();
  };
  const idle = (): void => {
    hostState.sessionSteerHold?.idle();
    const ended = hostState.turnActive;
    hostState.turnActive = false;
    hostState.nativeTurn = false;
    // A host-owned run keeps driving through advisory idle pulses between tool rounds.
    if (ended && !hostState.driving) publishInboundHealth();
    void finishHostIdleTurn();
  };
  connected.on("session_status", (event: ApiEvent) => {
    if (event.ev !== "session_status" || event.session_id !== hostState.sessionId) return;
    if (event.status === "idle") idle();
    else busy();
  });
  // The terminal can start a provider request without a session_status. Use the phases
  // Jcode's bridge counts as active so an owner's run cannot take the terminal's turn_done. The
  // host's own dispatched run is skipped, and so is a native turn already known, whose later phases
  // change nothing. A host prompt still waiting at the gate has sent nothing, so a phase then is a
  // native turn's.
  connected.on("connection_phase", (event: AnyApiEvent) => {
    if (event.ev !== "connection_phase" || !hostState.sessionId || event.session_id !== hostState.sessionId ||
        connected !== hostState.client || hostState.hostRun || hostState.nativeTurn === true) return;
    const phase = event.phase;
    if (phase === "authenticating" || phase === "connecting" || phase === "sending request" ||
        phase === "waiting for response" || phase === "streaming" ||
        (typeof phase === "string" && phase.startsWith("retrying ("))) busy();
  });
  // A terminal turn can fail or stop without a busy status. The stop names the session even when the
  // following error does not. Keep it until turn_done, without changing admission state.
  connected.on("turn_stopped", (event: AnyApiEvent) => {
    if (event.ev !== "turn_stopped" || !hostState.sessionId || event.session_id !== hostState.sessionId) return;
    // A host run's stop settles the carry it took (`settleHostRun`); its own run closes from run().
    if (hostState.hostRun) return void (hostState.hostRunEnd && (hostState.hostRunEnd.stopped = true));
    nativeStop = { sessionId: hostState.sessionId, reason: String(event.reason) };
    if (event.reason === "failure")
      tuiTurnError = { sessionId: hostState.sessionId, error: new Error("Jcode reported that the terminal turn failed.") };
  });
  connected.on("harness_error", (event: ApiEvent) => {
    if (event.ev !== "error" || ("session_id" in event && event.session_id !== hostState.sessionId)) return;
    // The SDK emits a request's reply that came after its waiter timed out here too. That is the
    // request's answer, which its own observer settles, never a turn's error.
    if (typeof (event as { reply_to?: unknown }).reply_to === "number") return;
    const error = new HarnessError(String(event.code ?? "internal"), String(event.message ?? "harness error"));
    if (hostState.turnActive && !hostState.hostRun && hostState.sessionId &&
        ("session_id" in event || tuiTurnError?.sessionId !== hostState.sessionId))
      tuiTurnError = { sessionId: hostState.sessionId, error };
    // A native turn's failure releases its own deliveries, whatever a waiting host prompt holds.
    if (!hostState.hostRun) settleNative(hostState, agent, "release");
    if (hostState.driving) return;
    agent.releaseInFlight(hostState.surfacedIds);
    hostState.surfacedIds = [];
    const condition = jcodeTurnCondition(error);
    if (condition) relayTurnCondition(condition);
  });
  /** A native turn's end settles its own deliveries now, before any later turn's frame. Acked only
   *  on a clean, complete end: no stop or error seen, `success` true where Jcode sends it, and no
   *  soft interrupt left queued. With some still queued, the next native turn's end settles them. */
  const endNativeTurn = (event: TurnDone): void => {
    const failure = tuiTurnError?.sessionId === event.session_id ? tuiTurnError.error : undefined;
    const stop = nativeStop?.sessionId === event.session_id ? nativeStop.reason : event.success === false ? String(event.stop_reason ?? "unknown") : undefined;
    const error = failure ?? (stop === undefined ? undefined : new Error(`Jcode reported that the terminal turn stopped: ${stop}.`));
    closeEventRun(error);
    settleNative(hostState, agent, error ? "release" : (event.pending_soft_interrupts ?? 0) > 0 ? "carry" : "ack");
  };
  connected.on("turn_done", (event: ApiEvent) => {
    if ("session_id" in event && event.session_id === hostState.sessionId) {
      // The SDK's run() takes turn_done as a turn's success. drive() clears the kept error for a
      // host-owned turn; a TUI-owned turn clears it here unless it relayed an error of its own.
      if (!hostState.driving && !hostState.turnConditionPublished) hostState.lastTurnError = undefined;
      // The host's own turn closes its run when run() settles, with the error if it failed. Jcode
      // sends a failed turn's error just before its turn_done, so closing here would close that turn
      // as finished.
      if (!hostState.hostRun) endNativeTurn(event as TurnDone);
      else if (hostState.hostRunEnd) {
        const done = event as TurnDone;
        hostState.hostRunEnd.stopped ||= done.success === false;
        hostState.hostRunEnd.pending = done.pending_soft_interrupts ?? 0;
      }
      tuiTurnError = nativeStop = undefined;
      idle();
    }
  });
}
