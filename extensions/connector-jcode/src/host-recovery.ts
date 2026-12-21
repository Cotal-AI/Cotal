/**
 * Bridge recovery for a jcode host session: one clean replacement of a lost Harness connection
 * over the same private session. createHostTurns creates it once over the shared `hostState`.
 */
import { type JcodeClient } from "@1jehuang/jcode-sdk";
import { type InboxItem } from "@cotal-ai/connector-core";
import { connectSteerClient, onAttachReply } from "./steer-replies.js";
import { writeJcodeDiagnostic } from "./startup-diagnostics.js";
import { BRIDGE_RECOVERY_WINDOW_MS, permanentBridgeRecoveryFailure } from "./host-support.js";
import type { HostTurnDeps, HostTurnState } from "./host-turns.js";
import type { SoftHandovers } from "./soft-handover.js";
import { settleNative } from "./turn-ledgers.js";
import { closeUnseenNativeTurn } from "./turn-events.js";

/** What bridge recovery reads from createHostTurns: host deps plus three of its sibling closures. */
export type BridgeRecoveryDeps = Pick<HostTurnDeps, "agent" | "BRIDGE_RECOVERY_RETRY_MS" | "closeEventRun" | "hasDriveWork" | "heldReservations" | "launchPrivateJcode" | "publishInboundHealth" | "handovers" | "releaseUnansweredSteers" | "shutdown" | "sleep" | "stopPrivateJcode"> & {
  drive: () => Promise<void>;
  unservedAutomatic: () => InboxItem[];
  watchClient: (connected: JcodeClient) => void;
};

/** A connector line that ends the seat, naming the last turn error while no turn has succeeded
 *  since it. Put that error before the recovery error so it remains visible if the manager cuts
 *  the end of the line. */
const endingLineOf = (lastTurnError: string | undefined, reason: string, recoveryError?: string): string =>
  lastTurnError === undefined
    ? `[cotal-jcode] ${reason}${recoveryError === undefined ? "" : `: ${recoveryError}`}\n`
    : `[cotal-jcode] ${reason}; last turn error: ${lastTurnError}` +
      `${recoveryError === undefined ? "" : `; recovery error: ${recoveryError}`}\n`;

/** Attach `client` to the host session within `deadline`. `newer` says whether the turn watcher
 *  applied a native busy or idle change from a frame read after the `attached` reply, which the SDK
 *  can deliver in the same read before this await resumes. The snapshot supersedes what a frame
 *  before the reply set, so that frame's native turn is cleared at the reply: a phase after it then
 *  counts as newer activity. Deliveries an injection named before the reply are released at the
 *  reply, before any later frame, or when the attach fails. */
async function attachWithin(client: JcodeClient, hostState: HostTurnState, handovers: SoftHandovers, deadline: number): Promise<{ status: string; newer: boolean }> {
  let atReply: number | undefined;
  handovers.attaching();
  const disarm = onAttachReply(client, () => {
    handovers.attachReplied();
    atReply = hostState.nativeStateChanges ?? 0;
    hostState.nativeTurn = false;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const attached = await Promise.race([
      client.attachSession(hostState.sessionId!),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("jcode connector: recovery attach exceeded its bounded window")), Math.max(1, deadline - Date.now()));
      }),
    ]);
    handovers.attachReplied();
    return { status: attached.status, newer: atReply !== undefined && (hostState.nativeStateChanges ?? 0) !== atReply };
  } finally {
    disarm();
    handovers.attachReplied();
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A same-session attach whose snapshot is idle, with no newer frame, is a terminal boundary the lost
 *  connection could not show: a native turn still open at the loss ended unseen, and an id answered
 *  `not_queued` that no injection named is in no turn. Both are settled before any work is redriven,
 *  as the turn watcher settles an unseen end. A busy snapshot keeps them: the bridge tracks that turn
 *  again from the snapshot (translate.rs:1730-1735), so its turn_done reaches the new connection. */
function settleIdleReattach(hostState: HostTurnState, deps: Pick<BridgeRecoveryDeps, "agent" | "closeEventRun" | "handovers">, nativeOpen: boolean): void {
  if (nativeOpen) closeUnseenNativeTurn(hostState, deps);
  deps.handovers.terminal();
}

/** Create the bridge recovery of one host session over its shared state. */
export function createBridgeRecovery(hostState: HostTurnState, deps: BridgeRecoveryDeps) {
  const { agent, BRIDGE_RECOVERY_RETRY_MS, hasDriveWork, heldReservations, launchPrivateJcode, publishInboundHealth, handovers, releaseUnansweredSteers, shutdown, sleep, stopPrivateJcode, drive, unservedAutomatic, watchClient } = deps;

  const endingLine = (reason: string, recoveryError?: string): string => endingLineOf(hostState.lastTurnError, reason, recoveryError);

  /**
   * A provider stall can take down Jcode's bridge while leaving the private session and its inbox
   * batch intact. Give that owned instance one clean replacement: the failed turn remains unacked,
   * we attach the exact session rather than creating a blank one, and only then let the normal
   * inbox driver see the pending work again. A second close is terminal — retry pacing belongs to
   * the turn policy, not an unbounded connector relaunch loop.
   */
  const recoverBridge = async (lost: JcodeClient, preserveInstance = false): Promise<void> => {
    if (hostState.stopping || lost !== hostState.client || hostState.reconnecting) return;
    if (hostState.bridgeRecoveryUsed) {
      if (preserveInstance) {
        hostState.queuedTurnTierStopped = true;
        writeJcodeDiagnostic(
          `[cotal-jcode] queued-turn acknowledgement remains ambiguous after its one connection recovery; ` +
            `preserving the private Jcode tree and stopping queued-turn attempts; ` +
            `${unservedAutomatic().length} automatic message(s) stay queued and UN-ACKED for redelivery\n`,
        );
        publishInboundHealth();
        return;
      }
      writeJcodeDiagnostic(endingLine("private Harness connection closed after its one recovery attempt"));
      await shutdown(1);
      return;
    }
    hostState.bridgeRecoveryUsed = true;
    hostState.reconnecting = true;
    hostState.sessionSteerChanged?.();
    // A native turn still open at the loss: its turn_done can only reach the lost connection.
    const nativeOpen = hostState.nativeTurn === true || hostState.native.ids.length > 0;
    hostState.turnActive = hostState.nativeTurn = false;
    hostState.driving = false;
    hostState.nativeTreePreserved = preserveInstance;
    // A kept daemon keeps its queue, so its handovers stay open and are cancelled by id on the new
    // connection. A replaced daemon took its queue with it.
    if (!preserveInstance) handovers.releaseAll();
    const kept = handovers.heldKeys();
    if (!preserveInstance) {
      agent.releaseInFlight(hostState.surfacedIds);
      hostState.surfacedIds = []; // a new tree redrives the durable batch, unlike a client-only replacement
      settleNative(hostState, agent, "release");
    }
    // The replacement redrives the durable batch, so reservations held against the lost bridge must
    // not keep those items unselectable on the new one. The exception is a batch an open handover
    // still holds on a kept daemon: its words may still be in that daemon's queue, so it stays
    // reserved until an injection names it or the cancel on the new connection releases it.
    for (const batch of [...heldReservations]) {
      if ([...batch].every((key) => kept.has(key))) continue;
      agent.releaseInFlight([...batch]);
      heldReservations.delete(batch);
    }
    hostState.reservedIds = new Set([...heldReservations].flatMap((batch) => [...batch]));
    void agent.setStatus("waiting").catch(() => {});
    let lastError: unknown;
    const deadline = Date.now() + BRIDGE_RECOVERY_WINDOW_MS;
    try {
      // The connector owns the private instance. Stop the whole broken tree before replacing it:
      // a surviving daemon still holds the private home's registry and socket, so a replacement
      // cannot own the same home until it is gone. The lost client's close listener is ignored
      // because reconnecting is already true, and the relaunch goes through the same
      // identity-capturing path as startup so teardown targets the replacement tree, not the corpse.
      if (preserveInstance) {
        // A connected client does not own the SDK instance. Closing it retires only this
        // connection's ambiguous replies, while the TUI keeps the native turn alive.
        await lost.close();
        hostState.client = undefined;
      } else await stopPrivateJcode();
      if (!hostState.sessionId) throw new Error("jcode connector: Harness connection closed before a session was established");
      for (;;) {
        let replacement: JcodeClient | undefined;
        try {
          replacement = preserveInstance
            ? await connectSteerClient(hostState.instance!.socketPath, Math.max(1, deadline - Date.now()))
            : await launchPrivateJcode(deadline);
          // Watched before attach_session is sent: Jcode can name a handover's injection in the same
          // read as the `attached` reply, before the attach's continuation runs. `reconnecting` still
          // holds every drive off it until the attach succeeds.
          hostState.client = replacement;
          watchClient(replacement);
          const attached = await attachWithin(replacement, hostState, handovers, deadline);
          // A new connection cannot deliver an event for a request made on the old one, so whatever
          // lapsed sends were still outstanding there can no longer emit into this session's
          // listeners. That is the only boundary in this protocol that genuinely restores
          // attributability, and crossing it is what lets acceptance be trusted again.
          hostState.acceptanceSuspectUntilBridgeReplaced = false;
          hostState.bridgeReplacementRequestedForSuspicion = false;
          hostState.unsettledLapsedDispatches = 0;
          // The deferral clock belongs to the connection whose run held attribution open. That
          // connection is gone, so a stale age must not make the replacement's first deferral look
          // already exhausted and force a second boundary on arrival.
          hostState.deferralStartedAt = undefined;
          hostState.deferralAnnounced = false;
          hostState.queuedTurnTierStopped = false;
          // Do not redrive into a TUI turn that is still running. The snapshot is the session's state as
          // of the reply; a native change the watcher read after the reply is newer and stands.
          if (preserveInstance && !attached.newer) hostState.turnActive = hostState.nativeTurn = attached.status !== "idle";
          if (preserveInstance && !attached.newer && attached.status === "idle") settleIdleReattach(hostState, deps, nativeOpen);
          if (handovers.pending) { handovers.cancelLost(); releaseUnansweredSteers(); }
          writeJcodeDiagnostic(`[cotal-jcode] recovered private Harness connection for session ${hostState.sessionId}\n`);
          void agent.setStatus(hostState.turnActive ? "working" : "idle").catch(() => {});
          break;
        } catch (error) {
          lastError = error;
          if (hostState.client === replacement) hostState.client = undefined;
          await replacement?.close().catch(() => {});
          if (!preserveInstance) await stopPrivateJcode();
          if (hostState.stopping) return;
          if (permanentBridgeRecoveryFailure(error)) throw error;
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw error;
          writeJcodeDiagnostic(
            `[cotal-jcode] private Harness replacement not ready yet; retrying inside its one recovery window: ${(error as Error).message}\n`,
          );
          await sleep(Math.min(BRIDGE_RECOVERY_RETRY_MS, remaining));
        }
      }
    } catch (error) {
      const failure = lastError ?? error;
      const reason = preserveInstance
        ? `same-bridge recovery ${permanentBridgeRecoveryFailure(failure)
          ? "permanently refused"
          : Date.now() >= deadline
            ? `window expired after ${BRIDGE_RECOVERY_WINDOW_MS}ms`
            : "failed"}; ending seat and stopping private Jcode tree`
        : "private Harness connection closed and recovery failed";
      writeJcodeDiagnostic(
        endingLine(reason, (failure as Error).message),
      );
      await shutdown(1);
    } finally {
      hostState.reconnecting = false;
      hostState.sessionSteerChanged?.();
      if (!hostState.stopping && hasDriveWork()) void drive();
    }
  };

  return { recoverBridge };
}
