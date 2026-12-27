/**
 * How a Jcode seat follows its session's turns from the Harness events: busy and idle, an error frame
 * of a turn the TUI owns, and the end of every turn.
 */
import { HarnessError, type AnyApiEvent, type ApiEvent, type JcodeClient } from "@1jehuang/jcode-sdk";
import { jcodeTurnCondition } from "./host-support.js";
import type { HostTurnDeps, HostTurnState } from "./host-turns.js";

/** The host sent a prompt and waits for its turn. */
export function beginHostRun(hostState: Pick<HostTurnState, "hostRun" | "runTurn">): void {
  hostState.hostRun = true;
  hostState.runTurn = undefined;
}

/** The host has closed its run. The session stays busy when Jcode began a turn of its own meanwhile: Jcode would answer a
 *  message sent now after that turn, whose turn_done would end the message's run. */
export function endHostRun(hostState: Pick<HostTurnState, "hostRun" | "runTurn" | "turnActive">): void {
  hostState.hostRun = false;
  hostState.turnActive = hostState.runTurn === "followed";
}

export function watchTurnEvents(
  connected: JcodeClient,
  hostState: HostTurnState,
  deps: Pick<HostTurnDeps, "agent" | "closeEventRun" | "relayTurnCondition" | "finishHostIdleTurn" | "publishInboundHealth">,
): void {
  const { agent, closeEventRun, relayTurnCondition, finishHostIdleTurn, publishInboundHealth } = deps;
  let tuiTurnError: { sessionId: string; error: Error } | undefined;
  const busy = (): void => {
    const started = !hostState.turnActive;
    hostState.turnActive = true;
    if (started && !hostState.driving) relayTurnCondition(null);
    publishInboundHealth();
  };
  const idle = (): void => {
    const ended = hostState.turnActive;
    hostState.turnActive = false;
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
  // Jcode's bridge counts as active so an owner's run cannot take the terminal's turn_done.
  connected.on("connection_phase", (event: AnyApiEvent) => {
    if (event.ev !== "connection_phase" || !hostState.sessionId || event.session_id !== hostState.sessionId ||
        connected !== hostState.client) return;
    const phase = event.phase;
    if (phase !== "authenticating" && phase !== "connecting" && phase !== "sending request" &&
        phase !== "waiting for response" && phase !== "streaming" &&
        !(typeof phase === "string" && phase.startsWith("retrying ("))) return;
    if (hostState.hostRun) {
      if (!hostState.runTurn) return;
      // The terminal reminds Jcode of open todos right after a turn, before the host has closed its run.
      hostState.runTurn = "followed";
    }
    if (!hostState.turnActive) busy();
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
    if (hostState.turnActive && !hostState.hostRun && hostState.sessionId &&
        ("session_id" in event || tuiTurnError?.sessionId !== hostState.sessionId))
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
      if (hostState.hostRun) hostState.runTurn = "ended";
      else closeEventRun(tuiTurnError?.sessionId === event.session_id ? tuiTurnError.error : undefined);
      tuiTurnError = undefined;
      idle();
    }
  });
}
