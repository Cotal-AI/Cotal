import type { ControlServerOpts, MeshAgent, QuiesceReply } from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";
import { savedJcodeSession } from "./host-session.js";
import { persistJcodeSession } from "./managed-session.js";
import { storedSessionsPath } from "./stored-sessions.js";

export function jcodeHostControl(agent: MeshAgent, state: HostTurnState, home: string, checkpoint: string | undefined, resume: () => void): Pick<ControlServerOpts, "onSession" | "onQuiesce" | "onUnquiesce"> {
  let latched: QuiesceReply | undefined;
  let resuming: ReturnType<MeshAgent["unquiesce"]> | undefined;
  return {
    onSession: () => state.initialized && !state.stopping && !agent.stopping && !state.reconnecting && state.client ? state.sessionId : undefined,
    onQuiesce: () => {
      if (state.stopping || agent.stopping) return { ok: false, reason: "the Jcode host is stopping" };
      if (resuming) return { ok: false, reason: "the Jcode host is unquiescing" };
      if (latched) return latched;
      if (state.reconnecting) return { ok: false, reason: "the private Jcode bridge is recovering its connection" };
      if (!state.initialized || !state.client || !state.sessionId) return { ok: false, reason: "the Jcode session is not ready" };
      if (!checkpoint) return { ok: false, reason: "this Jcode launch has no managed session record" };
      if (state.turnActive || state.hostRun) return { ok: false, reason: "a Jcode turn is running" };
      if (state.pendingKickoff !== undefined || state.pendingMentionWake || agent.inboxCount() > 0 || agent.queuedCommands > 0 || state.reservedIds.size > 0 || state.surfacedIds.length > 0)
        return { ok: false, reason: "a message or command is waiting to be delivered" };
      const workflow = agent.quiesceTurnRefusalReason();
      if (workflow) return { ok: false, reason: workflow };
      if (state.driving || state.steering || state.fallbackRunning || state.unsettledLapsedDispatches > 0 || state.acceptanceSuspectUntilBridgeReplaced || agent.hasPendingOptionWrite)
        return { ok: false, reason: "the Jcode session is still settling work" };
      // The terminal talks to the native server directly and can bypass the mesh gate.
      if (state.tui) return { ok: false, reason: "the Jcode terminal view is open" };
      if (!agent.connected || !agent.transportConnected) return { ok: false, reason: "the Jcode host is reconnecting to the mesh" };
      try {
        if (!savedJcodeSession(storedSessionsPath(home), state.sessionId)) return { ok: false, reason: "the Jcode session has no saved transcript in this seat's home" };
      } catch {
        return { ok: false, reason: "the saved Jcode session could not be verified" };
      }
      // Checkpoint and latch in the same event-loop turn as the queue and turn checks.
      persistJcodeSession(checkpoint, state.sessionId, "running");
      agent.quiesce();
      latched = { ok: true, sessionId: state.sessionId };
      return latched;
    },
    onUnquiesce: async () => {
      if (state.stopping || agent.stopping) return { ok: false, reason: "the Jcode host is stopping" };
      if (!latched && !resuming) return { ok: true };
      resuming ??= agent.unquiesce().finally(() => {
        resuming = undefined;
        if (!agent.quiesced) {
          latched = undefined;
          resume();
        }
      });
      await resuming;
      return { ok: true };
    },
  };
}
