import { backgroundWorkRefusal, type ControlServerOpts, type MeshAgent, type QuiesceReply } from "@cotal-ai/connector-core";
import { jcodeCommandRuns } from "./background-work.js";
import type { HostTurnState } from "./host-turns.js";
import { savedJcodeSession } from "./host-session.js";
import { persistJcodeSession } from "./managed-session.js";
import { storedSessionsPath } from "./stored-sessions.js";

/** How long a sleep waits for Jcode's answer after the terminal closed, and how often a reopen looks again for a finished recovery. */
const SETTLE_MS = 1_000, REOPEN_RETRY_MS = 250;

/** The terminal view this host started: a sleep closes it, a refused sleep or an unquiesce opens it again. */
export function jcodeView(agent: MeshAgent, state: HostTurnState, close: () => Promise<void>, launch: () => void) {
  let again: ReturnType<typeof setTimeout> | undefined;
  const view = {
    /** Whether the terminal's process still runs. */
    get open(): boolean { return state.tui !== undefined && state.tui.exitCode === null && state.tui.signalCode === null; },
    /** Close the terminal. A reopen that still waits belongs to an earlier sleep and is dropped. */
    close(): Promise<void> {
      clearTimeout(again);
      return close();
    },
    /** Start the terminal again after `close`, never while the agent is quiesced. A host that never had one gets none. */
    reopen(): void {
      clearTimeout(again);
      if (state.tui === undefined || view.open || state.stopping || agent.quiesced) return;
      // A recovery that replaces Jcode's server opens the terminal itself, once the session is attached.
      if (state.reconnecting) again = setTimeout(view.reopen, REOPEN_RETRY_MS).unref();
      else launch();
    },
  };
  return view;
}

/** Read the session once, so the events of a turn that the terminal started as it closed have arrived. Jcode's own session
 *  status cannot say it: it reads "attached" also while a turn runs. */
async function eventsSettled(state: HostTurnState): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      state.client!.getHistory(state.sessionId!).then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), SETTLE_MS); }),
    ]);
  } catch { return false; }
  finally { clearTimeout(timer); }
}

export function jcodeHostControl(
  agent: MeshAgent, state: HostTurnState, home: string, checkpoint: string | undefined, view: ReturnType<typeof jcodeView>, resume: () => void,
): Pick<ControlServerOpts, "onSession" | "onSleepCheck" | "onQuiesce" | "onUnquiesce"> {
  let latched: QuiesceReply | undefined;
  let closing: Promise<QuiesceReply> | undefined;
  let resuming: ReturnType<MeshAgent["unquiesce"]> | undefined;

  const refusal = (): string | undefined => {
    if (state.stopping || agent.stopping) return "the Jcode host is stopping";
    if (state.reconnecting) return "the private Jcode bridge is recovering its connection";
    if (!state.initialized || !state.client || !state.sessionId) return "the Jcode session is not ready";
    if (!checkpoint) return "this Jcode launch has no managed session record";
    if (state.turnActive || state.hostRun) return "a Jcode turn is running";
    // A message that only waits to be read starts no turn, so it holds no sleep.
    if (state.pendingKickoff !== undefined || state.pendingMentionWake || agent.inboxCount("automatic") > 0 || agent.queuedCommands > 0 || state.reservedIds.size > 0 || state.surfacedIds.length > 0)
      return "a message or command is waiting to be delivered";
    const workflow = agent.quiesceTurnRefusalReason();
    if (workflow) return workflow;
    if (state.driving || state.steering || state.fallbackRunning || state.unsettledLapsedDispatches > 0 || state.acceptanceSuspectUntilBridgeReplaced || agent.hasPendingOptionWrite)
      return "the Jcode session is still settling work";
    if (!agent.connected || !agent.transportConnected) return "the Jcode host is reconnecting to the mesh";
    if (jcodeCommandRuns(state.sessionId)) return backgroundWorkRefusal("command");
    try {
      return savedJcodeSession(storedSessionsPath(home), state.sessionId) ? undefined : "the Jcode session has no saved transcript in this seat's home";
    } catch {
      return "the saved Jcode session could not be verified";
    }
  };
  const latch = (): QuiesceReply => {
    const reason = view.open ? "the Jcode terminal view opened again" : refusal();
    if (reason) return { ok: false, reason };
    // Checkpoint and latch in the same event-loop turn as the queue and turn checks.
    persistJcodeSession(checkpoint, state.sessionId, "running");
    agent.quiesce();
    return latched = { ok: true, sessionId: state.sessionId! };
  };
  /** The terminal talks to Jcode's server directly and can bypass the mesh gate, so it closes before the gate is raised. */
  const closeAndLatch = async (): Promise<QuiesceReply> => {
    try {
      await view.close();
      if (view.open) return { ok: false, reason: "the Jcode terminal view did not close in time" };
      const reason = refusal();
      if (reason) return { ok: false, reason };
      if (!await eventsSettled(state)) return { ok: false, reason: "Jcode did not answer after its terminal view closed" };
      return latch();
    } finally {
      if (!agent.quiesced) view.reopen();
    }
  };
  return {
    onSession: () => state.initialized && !state.stopping && !agent.stopping && !state.reconnecting && state.client ? state.sessionId : undefined,
    // Jcode also has schedules and swarms that go on without a turn, and it does not report those.
    onSleepCheck: (asked) => {
      if (!asked) return undefined;
      const reason = closing ? "the Jcode terminal view is still closing for a sleep" : resuming ? "the Jcode host is unquiescing" : refusal();
      return reason ? { ok: false, reason } : { ok: true, sessionId: state.sessionId!, background: "unknown" };
    },
    onQuiesce: () => {
      if (resuming) return { ok: false, reason: "the Jcode host is unquiescing" };
      if (closing) return closing;
      if (latched && !state.stopping && !agent.stopping) return latched;
      if (!view.open) return latch();
      const reason = refusal();
      if (reason) return { ok: false, reason };
      closing = closeAndLatch().finally(() => { closing = undefined; });
      return closing;
    },
    onUnquiesce: async () => {
      if (state.stopping || agent.stopping) return { ok: false, reason: "the Jcode host is stopping" };
      if (closing) return { ok: false, reason: "the Jcode terminal view is still closing for a sleep" };
      if (!latched && !resuming) return { ok: true };
      resuming ??= agent.unquiesce().finally(() => {
        resuming = undefined;
        if (!agent.quiesced) {
          latched = undefined;
          view.reopen();
          resume();
        }
      });
      await resuming;
      return { ok: true };
    },
  };
}
