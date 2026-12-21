/**
 * A busy state the turn watcher infers from a frame that carries no turn identity: a native prompt's
 * echo, or Jcode refusing a host send because a turn runs. Jcode v1.11.8 starts a turn before it fans
 * out the echo (server/client_lifecycle.rs:1115-1160 at the tag), so a short turn's terminal can come
 * first, with nothing after it. A history read cannot settle that: the daemon writes a `turn_state`
 * straight before every History on this connection (server/history_serving.rs:21-42), the bridge
 * counts that as newer activity (translate.rs:1440-1449), and so drops the History's own status
 * (translate.rs:2262-2263). So a provider phase or a status confirms the inference, a terminal ends
 * it, and otherwise Jcode is asked after {@link INFERRED_BUSY_CHECK_MS}. Its `info` command takes the
 * session's agent with try_lock (server/client_lifecycle.rs:2407-2408). A message's turn takes that
 * lock when it starts (server/client_processing.rs:231) and its spawned run holds it for the whole
 * run (server/client_processing.rs:395-401, server/turn_failover.rs:330). Jcode's refusal of that
 * try_lock keeps the state and asks again later; so does a request that gets no answer, because no
 * answer says nothing about the session. A request that times out is also a reply lost on this
 * connection, which retires it as a lost steer reply does, so a connection that stops answering
 * cannot hold the seat busy for good. Any other answer clears the state. A newer echo starts a fresh
 * wait, and an answer applies only to the wait it was asked in. `RuntimeCommand::Info` only builds
 * JSON from the agent's getters (server/runtime_commands.rs:131-143), so the probe changes nothing in
 * the daemon's session; its refusal does change the bridge's record of the turn, as below.
 * Its guard can delay a native message's start, which waits on `agent.lock()`
 * (server/client_processing.rs:231), but cannot refuse that message or change its turn: the refusal
 * at server/client_processing.rs:220 checks the sending connection's own `client_is_processing`
 * (server/client_lifecycle.rs:279). While it holds the guard, another caller that takes the session's
 * agent with try_lock (an owner runtime command such as `fast`, a native-controls read, usage's own
 * `info`, or a terminal's no-reply context message) is refused as busy for that moment; nothing of
 * that call ran, and usage's `info` at a turn's end already behaves this way
 * (server/client_processing.rs:143; server/client_lifecycle.rs:980, 2333, 2370, 2407).
 */
import { HarnessError, type JcodeClient } from "@1jehuang/jcode-sdk";
import type { HostPrompt, HostTurnDeps, HostTurnState } from "./host-turns.js";

/** How long an inferred busy state waits for a confirming frame before Jcode is asked. */
const INFERRED_BUSY_CHECK_MS = 1_500;
const INFERRED_BUSY_MAX_MS = 30_000;
/** Jcode's refusal of `info` while a turn holds the session (server/client_lifecycle.rs:2407 at the tag). */
const SESSION_BUSY_REFUSAL = "Session is busy. Retry this runtime command after the current turn.";

type Host = Pick<HostTurnState, "client" | "sessionId" | "stopping" | "driving" | "turnActive" | "nativeTurn" | "nativeStateChanges" | "replyLost">;

/** What one `info` request told the seat: a turn holds the session, none does, or nothing. */
type SessionProbe = "held" | "free" | "no-answer";

/** The inferred busy state of one connection, as the turn watcher drives it. */
export interface InferredBusy {
  /** A frame with no turn identity set the seat busy: start a fresh wait, ending any earlier one. */
  inferred(): void;
  /** A phase, a status or a terminal settled the state: end the wait. */
  confirmed(): void;
  /** A frame that sets the bridge's record of a running turn arrived: a phase or a busy status. */
  restored(): void;
  /** Jcode refused a host send as busy, which clears the bridge's record of the running turn. */
  refused(): void;
  /** A native turn's terminal reached the seat. */
  ended(): void;
}

/** Follows the inferred busy state of `connected`. When Jcode answers that no turn holds the session,
 *  or the bridge runs no runtime commands, the native turn is cleared and the seat drives what waited.
 *
 *  Jcode's bridge does not list `runtime_command` among the requests whose error is only a reply
 *  (translate/control_replies.rs:48-56), so a refused probe takes its turn-error branch and clears the
 *  bridge's own record that a turn runs (translate.rs:2532-2538), as a refused host send does. A
 *  native turn's `done` then becomes a turn_done only if a later phase or status restored that record
 *  (translate.rs:2027-2033; 1628, 1733). So after such a refusal the seat keeps asking, even when a
 *  frame ended the wait before the refusal's answer came, and an answer that no turn holds the
 *  session, with no native terminal or restoring frame seen since, is that turn's end: `endedUnseen`
 *  settles it as an end of unknown outcome before the state clears. */
export function followInferredBusy(
  connected: JcodeClient,
  host: Host,
  deps: Pick<HostTurnDeps, "publishInboundHealth" | "finishHostIdleTurn">,
  endedUnseen: () => void,
): InferredBusy {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  // A wait is armed or its probe is out.
  let waiting = false;
  // Jcode refused a request on this connection since the last native terminal or restoring frame.
  let recordCleared = false;
  const confirmed = (): void => {
    generation++;
    clearTimeout(timer);
    timer = undefined;
    waiting = false;
  };
  const clear = (): void => {
    confirmed();
    if (recordCleared) {
      recordCleared = false;
      endedUnseen();
    }
    host.nativeStateChanges = (host.nativeStateChanges ?? 0) + 1;
    host.nativeTurn = false;
    if (!host.driving) host.turnActive = false;
    deps.publishInboundHealth();
    void deps.finishHostIdleTurn();
  };
  const live = (): boolean => !host.stopping && connected === host.client && host.nativeTurn === true && host.sessionId !== undefined;
  const arm = (delay: number): void => {
    const mine = generation;
    const changes = host.nativeStateChanges;
    const current = (): boolean => mine === generation && host.nativeStateChanges === changes && live();
    waiting = true;
    timer = setTimeout(() => {
      timer = undefined;
      if (!current()) {
        if (mine === generation) waiting = false;
        return;
      }
      if (typeof connected.supports !== "function" || !connected.supports("runtime_commands")) return clear();
      void probeSession(connected, host.sessionId!, () => host.replyLost?.(connected)).then((probe) => {
        if (probe === "held") recordCleared = true;
        if (current()) return probe === "free" ? clear() : arm(Math.min(delay * 2, INFERRED_BUSY_MAX_MS));
        if (mine === generation) waiting = false;
        // The wait ended while this probe was out. A refusal the bridge took after the frame that
        // ended it cleared the bridge's record again, so the turn's end may never come: keep asking.
        if (probe === "held" && !waiting && live()) arm(INFERRED_BUSY_CHECK_MS);
      });
    }, delay);
    timer.unref?.();
  };
  return {
    inferred: () => {
      confirmed();
      arm(INFERRED_BUSY_CHECK_MS);
    },
    confirmed,
    restored: () => {
      recordCleared = false;
    },
    refused: () => {
      recordCleared = true;
    },
    ended: () => {
      recordCleared = false;
    },
  };
}

/** Asks Jcode whether a turn holds `sessionId` now. Only Jcode's own refusal of the session lock means
 *  held, and any other reply means free. A request that failed is no answer; one that timed out is
 *  also reported through `lost`, as a reply lost on this connection. */
async function probeSession(client: JcodeClient, sessionId: string, lost: () => void): Promise<SessionProbe> {
  try {
    // The SDK 1.1.0 request union predates `runtime_command`, which the bridge serves.
    const reply = (await client.request({ req: "runtime_command", session_id: sessionId, command: "info" } as unknown as Parameters<JcodeClient["request"]>[0])) as unknown as Record<string, unknown>;
    return reply.ev === "error" && reply.message === SESSION_BUSY_REFUSAL ? "held" : "free";
  } catch (error) {
    if (error instanceof HarnessError && error.code === "timeout") lost();
    return "no-answer";
  }
}

/** Jcode refused a host send because a turn this seat did not see holds the session
 *  (server/client_processing.rs:220-227 at the tag), so nothing of the send ran. A kickoff it carried
 *  stays pending and unspent, and a briefing it carried is owed again. The turn watcher marks the
 *  session busy on that refusal, at the send's own turn_done. */
export function keepBusyRefused(host: Pick<HostTurnState, "pendingKickoff" | "briefed">, prompt: Pick<HostPrompt, "kickoff" | "briefing">): void {
  if (prompt.kickoff !== undefined && host.pendingKickoff === undefined) host.pendingKickoff = prompt.kickoff;
  if (prompt.briefing) host.briefed = false;
}
