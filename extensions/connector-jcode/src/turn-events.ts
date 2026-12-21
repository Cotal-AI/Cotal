/**
 * How a Jcode seat follows its session's turns from the Harness events: busy and idle, an error frame
 * of a turn the TUI owns, and the end of every turn.
 */
import { HarnessError, type AnyApiEvent, type ApiEvent, type JcodeClient } from "@1jehuang/jcode-sdk";
import { isJcodeBusyRefusal, jcodeTurnCondition } from "./host-support.js";
import { settleNative } from "./turn-ledgers.js";
import { followInferredBusy } from "./inferred-busy.js";
import type { HostTurnDeps, HostTurnState } from "./host-turns.js";

/** `turn_done` as Jcode's bridge sends it. SDK 1.1.0 declares only `session_id`; from 1.6.0 Jcode adds
 *  `success` and `stop_reason`. */
type TurnDone = { session_id: string; success?: boolean; stop_reason?: unknown };

/** The phases Jcode's bridge counts as active. */
function isActivePhase(phase: unknown): boolean {
  return phase === "authenticating" || phase === "connecting" || phase === "sending request" ||
    phase === "waiting for response" || phase === "streaming" ||
    (typeof phase === "string" && phase.startsWith("retrying ("));
}

/** A native turn's error at its end: an error or a stop Jcode reported for it, or `success` false. */
function nativeTurnError(
  event: TurnDone,
  tuiTurnError: { sessionId: string; error: Error } | undefined,
  nativeStop: { sessionId: string; reason: string } | undefined,
): Error | undefined {
  const failure = tuiTurnError?.sessionId === event.session_id ? tuiTurnError.error : undefined;
  const stop = nativeStop?.sessionId === event.session_id ? nativeStop.reason : event.success === false ? String(event.stop_reason ?? "unknown") : undefined;
  return failure ?? (stop === undefined ? undefined : new Error(`Jcode reported that the terminal turn stopped: ${stop}.`));
}

/** A native turn ended with no turn_done this seat could see: its run closes as an end of unknown
 *  outcome, and its deliveries go back unacked, so no later turn's end can ack them. */
export function closeUnseenNativeTurn(hostState: HostTurnState, deps: Pick<HostTurnDeps, "agent" | "closeEventRun">): void {
  deps.closeEventRun(new Error("Jcode's terminal turn ended without a turn end this seat could see."));
  settleNative(hostState, deps.agent, "release");
}

/** The native turn that held the session ended after Jcode's bridge had dropped its record of that
 *  turn, so no turn_done came: it is closed as unseen, and that end is its terminal boundary. */
function endUnseenNativeTurn(hostState: HostTurnState, deps: Pick<HostTurnDeps, "agent" | "closeEventRun" | "releaseUnansweredSteers" | "handovers">): void {
  closeUnseenNativeTurn(hostState, deps);
  deps.handovers.terminal();
  deps.releaseUnansweredSteers();
}

export function watchTurnEvents(
  connected: JcodeClient,
  hostState: HostTurnState,
  deps: Pick<HostTurnDeps, "agent" | "closeEventRun" | "relayTurnCondition" | "finishHostIdleTurn" | "publishInboundHealth" | "releaseUnansweredSteers" | "handovers">,
): void {
  const { agent, closeEventRun, relayTurnCondition, finishHostIdleTurn, publishInboundHealth, releaseUnansweredSteers, handovers } = deps;
  const inference = followInferredBusy(connected, hostState, deps, () => {
    endUnseenNativeTurn(hostState, deps);
    tuiTurnError = nativeStop = undefined;
  });
  let tuiTurnError: { sessionId: string; error: Error } | undefined;
  // Any stop Jcode reported for the native turn, whatever its reason: such a turn did not end cleanly.
  let nativeStop: { sessionId: string; reason: string } | undefined;
  // A host send Jcode refused as busy: the turn that holds the session outlives that send's turn_done.
  let busyRefused = false;
  // A native turn known only from a frame with no turn identity, which Jcode must confirm or end. Each
  // such frame is newer activity, so it starts a fresh wait even when a native turn is already known.
  const inferBusy = (): void => {
    if (hostState.nativeTurn !== true) busy();
    inference.inferred();
  };
  const busy = (): void => {
    inference.confirmed();
    const started = !hostState.turnActive;
    hostState.nativeStateChanges = (hostState.nativeStateChanges ?? 0) + 1;
    hostState.turnActive = true;
    hostState.nativeTurn = true;
    if (started && !hostState.driving) relayTurnCondition(null);
    publishInboundHealth();
  };
  const idle = (): void => {
    inference.confirmed();
    hostState.sessionSteerHold?.idle();
    const ended = hostState.turnActive;
    hostState.nativeStateChanges = (hostState.nativeStateChanges ?? 0) + 1;
    hostState.turnActive = false;
    hostState.nativeTurn = false;
    // A host-owned run keeps driving through advisory idle pulses between tool rounds.
    if (ended && !hostState.driving) publishInboundHealth();
    void finishHostIdleTurn();
  };
  connected.on("session_status", (event: ApiEvent) => {
    if (event.ev !== "session_status" || event.session_id !== hostState.sessionId) return;
    // Jcode's bridge turns the daemon's subscribe notice into `attached`, apart from the attach
    // reply and in either order with it. It says nothing about a turn.
    if (event.status === "attached") return;
    if (event.status === "idle") return void (inference.idled(), idle());
    inference.restored();
    busy();
  });
  // The terminal can start a provider request without a session_status. Use the phases
  // Jcode's bridge counts as active so an owner's run cannot take the terminal's turn_done. The
  // host's own run is skipped while its turn is open on the wire; after its turn_done, while the host
  // still waits on a steer's reply, a phase is a native turn's. A phase of a native turn already known
  // confirms it. A host prompt still waiting at the gate has sent nothing, so a phase then is a
  // native turn's.
  connected.on("connection_phase", (event: AnyApiEvent) => {
    if (event.ev !== "connection_phase" || !hostState.sessionId || event.session_id !== hostState.sessionId ||
        connected !== hostState.client || hostState.hostTurnOpen === true) return;
    if (!isActivePhase(event.phase)) return;
    inference.restored();
    if (hostState.nativeTurn === true) inference.confirmed();
    else busy();
  });
  // Jcode forwards a native prompt it accepted with the bound session's id, possibly before any
  // phase, and also after a short turn's terminal. It carries no turn identity, so the busy state it
  // sets lasts until Jcode confirms or ends it, or answers that no turn holds the session.
  connected.on("peer_user_message", (event: AnyApiEvent) => {
    if (event.ev !== "peer_user_message" || !hostState.sessionId || event.session_id !== hostState.sessionId ||
        connected !== hostState.client || hostState.hostTurnOpen === true) return;
    inferBusy();
  });
  // A terminal turn can fail or stop without a busy status. The stop names the session even when the
  // following error does not. Keep it until turn_done, without changing admission state.
  connected.on("turn_stopped", (event: AnyApiEvent) => {
    if (event.ev !== "turn_stopped" || !hostState.sessionId || event.session_id !== hostState.sessionId) return;
    // The host's own run closes from run(); its stop decides only the deliveries Jcode named into it.
    if (hostState.hostTurnOpen) return void (hostState.hostRunStopped = true);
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
    // After the host run's turn_done, an error is a later native turn's, though run() has not settled.
    const native = !hostState.hostTurnOpen;
    if (hostState.turnActive && native && hostState.sessionId &&
        ("session_id" in event || tuiTurnError?.sessionId !== hostState.sessionId))
      tuiTurnError = { sessionId: hostState.sessionId, error };
    // A native turn's failure releases its own deliveries, whatever a waiting host prompt holds.
    if (native) settleNative(hostState, agent, "release");
    // Jcode refuses a send while a turn this seat did not see holds the session
    // (server/client_processing.rs:220-227 at the tag), as one a steer started on its receipt can.
    else if (isJcodeBusyRefusal(error)) {
      busyRefused = true;
      inference.refused();
      inferBusy();
    }
    if (hostState.driving) return;
    agent.releaseInFlight(hostState.surfacedIds);
    hostState.surfacedIds = [];
    const condition = jcodeTurnCondition(error);
    if (condition) relayTurnCondition(condition);
  });
  /** A native turn's end settles its own deliveries now, before any later turn's frame. Acked only
   *  on a clean end: no stop or error seen, and `success` true where Jcode sends it. */
  const endNativeTurn = (event: TurnDone): void => {
    inference.ended();
    const error = nativeTurnError(event, tuiTurnError, nativeStop);
    closeEventRun(error);
    settleNative(hostState, agent, error ? "release" : "ack");
  };
  // The cancel's answer, in wire order: applied before any later frame of the same read, and the same
  // way when it comes after the SDK's timeout. What it released is driven at once on an idle seat.
  connected.on("soft_interrupts_cancelled", (event: AnyApiEvent) => {
    if (connected !== hostState.client || !handovers.cancelAnswered(event as { cancelled?: unknown; not_queued?: unknown })) return;
    if (!hostState.turnActive && !hostState.driving) void finishHostIdleTurn();
  });
  connected.on("turn_done", (event: ApiEvent) => {
    if ("session_id" in event && event.session_id === hostState.sessionId) {
      // The SDK's run() takes turn_done as a turn's success. drive() clears the kept error for a
      // host-owned turn; a TUI-owned turn clears it here unless it relayed an error of its own.
      if (!hostState.driving && !hostState.turnConditionPublished) hostState.lastTurnError = undefined;
      // The host's own turn closes its run when run() settles, with the error if it failed. Jcode
      // sends a failed turn's error just before its turn_done, so closing here would close that turn
      // as finished.
      if (!hostState.hostTurnOpen) endNativeTurn(event as TurnDone);
      // The host run's outcome and deliveries are fixed at its own terminal frame. Every later frame
      // of the same read, such as a turn Jcode starts and fails, is the next turn's.
      else hostState.hostRunEnd = { stopped: hostState.hostRunStopped === true || (event as TurnDone).success === false, taken: handovers.takeHostTaken() };
      hostState.hostTurnOpen = false;
      tuiTurnError = nativeStop = undefined;
      // A delivery the cancel answered not_queued that no injection named before this terminal is in
      // no turn. Then each turn's end, host or native, cancels what no injection named. An advisory
      // idle between a host run's tool rounds is not an end.
      handovers.terminal();
      releaseUnansweredSteers();
      idle();
      if (busyRefused) {
        busyRefused = false;
        inferBusy();
      }
    }
  });
}
