/**
 * How a Jcode seat follows its session's turns from the Harness events: busy and idle, an error frame
 * of a turn the TUI owns, and the end of every turn.
 */
import { HarnessError, type AnyApiEvent, type ApiEvent, type JcodeClient, type RunOptions, type TurnResult } from "@1jehuang/jcode-sdk";
import { noteGiven } from "./held-messages.js";
import { jcodeTurnCondition } from "./host-support.js";
import type { HostTurnDeps, HostTurnState } from "./host-turns.js";

/** The host's claim on the session ends without a turn_done, so no event would free it. A recovery that replaced the client
 *  has set the record for the new one. */
export function releaseSession(client: JcodeClient | undefined, hostState: Pick<HostTurnState, "client" | "reconnecting" | "turnActive">): void {
  if (!hostState.reconnecting && hostState.client === client) hostState.turnActive = false;
}

/** Whether a turn runs that can take a message. While the host only prepares its next prompt none does, and that prompt
 *  carries every waiting message: one handed over beside it would reach the session twice. */
export const turnRuns = (hostState: Pick<HostTurnState, "hostRun" | "turnActive">): boolean => hostState.hostRun || hostState.turnActive;

/** Send a prompt as the host's run. Its turn_done frees the session, and from then on the events alone say whether Jcode is
 *  busy: it may begin a turn of its own while the host still closes this one. `done` says whether that turn_done came: the
 *  SDK ends a run without an error also when its connection closes. */
export function startRun(client: JcodeClient, hostState: HostTurnState, text: string, options: RunOptions): { turn: Promise<TurnResult>; done(): boolean } {
  const sessionId = hostState.sessionId!;
  let ended = false;
  const noteEnd = (event: ApiEvent): void => {
    if ("session_id" in event && event.session_id === sessionId) ended = true;
  };
  client.on("turn_done", noteEnd);
  const turn = client.run(sessionId, text, options).catch((error: unknown) => {
    if (!ended) releaseSession(client, hostState);
    throw error;
  }).finally(() => client.off("turn_done", noteEnd));
  return { turn, done: () => ended };
}

export function watchTurnEvents(
  connected: JcodeClient,
  hostState: HostTurnState,
  deps: Pick<HostTurnDeps, "agent" | "closeEventRun" | "relayTurnCondition" | "finishHostIdleTurn" | "publishInboundHealth">,
): void {
  const { agent, closeEventRun, relayTurnCondition, finishHostIdleTurn, publishInboundHealth } = deps;
  let tuiTurnError: { sessionId: string; error: Error } | undefined;
  /** Whether a recovery has replaced this client: what its connection still reports is not the present one's. */
  const replaced = (): boolean => connected !== hostState.client;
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
    if (ended && !hostState.driving) hostState.idleShown = publishInboundHealth();
    void finishHostIdleTurn();
  };
  connected.on("session_status", (event: ApiEvent) => {
    if (event.ev !== "session_status" || event.session_id !== hostState.sessionId || replaced()) return;
    if (event.status === "idle") idle();
    else busy();
  });
  // The terminal can start a provider request without a session_status. Use the phases
  // Jcode's bridge counts as active so an owner's run cannot take the terminal's turn_done. The
  // terminal reminds Jcode of open todos right after a turn, while the host still closes its run.
  connected.on("connection_phase", (event: AnyApiEvent) => {
    if (event.ev !== "connection_phase" || !hostState.sessionId || event.session_id !== hostState.sessionId ||
        replaced() || hostState.turnActive) return;
    const phase = event.phase;
    if (phase === "authenticating" || phase === "connecting" || phase === "sending request" ||
        phase === "waiting for response" || phase === "streaming" ||
        (typeof phase === "string" && phase.startsWith("retrying ("))) busy();
  });
  // A terminal turn can fail without a busy status. The stop names the session even when the
  // following error does not. Keep the failure until turn_done, without changing admission state.
  connected.on("turn_stopped", (event: AnyApiEvent) => {
    if (event.ev !== "turn_stopped" || event.reason !== "failure" || hostState.hostRun || replaced() ||
        !hostState.sessionId || event.session_id !== hostState.sessionId) return;
    tuiTurnError = { sessionId: hostState.sessionId, error: new Error("Jcode reported that the terminal turn failed.") };
  });
  connected.on("harness_error", (event: ApiEvent) => {
    if (event.ev !== "error" || ("session_id" in event && event.session_id !== hostState.sessionId) || replaced()) return;
    const error = new HarnessError(String(event.code ?? "internal"), String(event.message ?? "harness error"));
    // The terminal's turn can also run while the host prepares its own prompt.
    const terminals = hostState.turnActive && !hostState.hostRun;
    if (terminals && hostState.sessionId && ("session_id" in event || tuiTurnError?.sessionId !== hostState.sessionId))
      tuiTurnError = { sessionId: hostState.sessionId, error };
    if (hostState.driving && !terminals) return;
    noteGiven(hostState);
    agent.releaseInFlight(hostState.surfacedIds);
    hostState.surfacedIds = [];
    const condition = jcodeTurnCondition(error);
    if (condition) relayTurnCondition(condition, error.message);
  });
  connected.on("turn_done", (event: ApiEvent) => {
    if ("session_id" in event && event.session_id === hostState.sessionId && !replaced()) {
      // The SDK's run() takes turn_done as a turn's success. drive() clears the kept error for a
      // host-owned turn; a TUI-owned turn clears it here unless it relayed an error of its own.
      if (!hostState.driving && !hostState.turnConditionPublished) hostState.lastTurnError = undefined;
      // The host's own turn closes its run when run() settles, with the error if it failed. Jcode
      // sends a failed turn's error just before its turn_done, so closing here would close that turn
      // as finished.
      if (!hostState.hostRun) closeEventRun(tuiTurnError?.sessionId === event.session_id ? tuiTurnError.error : undefined);
      tuiTurnError = undefined;
      idle();
    }
  });
}
