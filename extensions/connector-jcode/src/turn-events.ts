/**
 * How a Jcode seat follows its session's turns from the Harness events: busy and idle, an error frame
 * of a turn the TUI owns, and the end of every turn.
 */
import { HarnessError, type AnyApiEvent, type ApiEvent, type JcodeClient } from "@1jehuang/jcode-sdk";
import { jcodeTurnCondition } from "./host-support.js";
import type { HostTurnDeps, HostTurnState } from "./host-turns.js";

export function watchTurnEvents(
  connected: JcodeClient,
  hostState: HostTurnState,
  deps: Pick<HostTurnDeps, "agent" | "closeEventRun" | "relayTurnCondition" | "finishHostIdleTurn" | "publishInboundHealth">,
): void {
  const { agent, closeEventRun, relayTurnCondition, finishHostIdleTurn, publishInboundHealth } = deps;
  let tuiTurnError: { sessionId: string; error: Error } | undefined;
  connected.on("session_status", (event: ApiEvent) => {
    if (!("session_id" in event) || event.session_id !== hostState.sessionId || event.ev !== "session_status") return;
    // Advisory idle between tool rounds does not mean the Cotal-owned run() has ended.
    // steerPending keys off sessionBusy() (driving || turnActive) so that pulse cannot drop a DM.
    const started = !hostState.turnActive && event.status !== "idle";
    hostState.turnActive = event.status !== "idle";
    if (started && !hostState.driving) relayTurnCondition(null);
    if (!hostState.turnActive) void finishHostIdleTurn();
    else publishInboundHealth();
  });
  // A terminal turn can fail without a busy status. The stop names the session even when the
  // following error does not. Keep the failure until turn_done, without changing admission state.
  connected.on("turn_stopped", (event: AnyApiEvent) => {
    if (event.ev !== "turn_stopped" || event.reason !== "failure" || hostState.hostRun ||
        !hostState.sessionId || event.session_id !== hostState.sessionId) return;
    tuiTurnError = { sessionId: hostState.sessionId, error: new Error("Jcode reported that the terminal turn failed.") };
  });
  connected.on("harness_error", (event: ApiEvent) => {
    if (event.ev !== "error" || ("session_id" in event && event.session_id !== hostState.sessionId)) return;
    const error = new HarnessError(String(event.code ?? "internal"), String(event.message ?? "harness error"));
    if (hostState.turnActive && !hostState.hostRun && hostState.sessionId)
      tuiTurnError = { sessionId: hostState.sessionId, error };
    if (hostState.driving) return;
    agent.releaseInFlight(hostState.surfacedIds);
    hostState.surfacedIds = [];
    const condition = jcodeTurnCondition(error);
    if (condition) relayTurnCondition(condition);
  });
  connected.on("turn_done", (event: ApiEvent) => {
    if ("session_id" in event && event.session_id === hostState.sessionId) {
      // The SDK's run() takes turn_done as a turn's success. drive() clears the kept error for a
      // host-owned turn; a TUI-owned turn clears it here unless it relayed an error of its own.
      if (!hostState.driving && !hostState.turnConditionPublished) hostState.lastTurnError = undefined;
      // The host's own turn closes its run when run() settles, with the error if it failed. Jcode
      // sends a failed turn's error just before its turn_done, so closing here would close that turn
      // as finished.
      if (!hostState.hostRun) closeEventRun(tuiTurnError?.sessionId === event.session_id ? tuiTurnError.error : undefined);
      tuiTurnError = undefined;
      hostState.turnActive = false;
      void finishHostIdleTurn();
    }
  });
}
