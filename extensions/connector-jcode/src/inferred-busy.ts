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
 * run (server/client_processing.rs:395-401, server/turn_failover.rs:330): a busy refusal keeps the
 * state and asks again later, and any other outcome clears it. `RuntimeCommand::Info` only builds
 * JSON from the agent's getters (server/runtime_commands.rs:131-143), so the probe changes nothing.
 * Its guard can delay a native message's start, which waits on `agent.lock()`
 * (server/client_processing.rs:231), but cannot refuse that message or change its turn: the refusal
 * at server/client_processing.rs:220 checks the sending connection's own `client_is_processing`
 * (server/client_lifecycle.rs:279). While it holds the guard, another caller that takes the session's
 * agent with try_lock (an owner runtime command such as `fast`, a native-controls read, usage's own
 * `info`, or a terminal's no-reply context message) is refused as busy for that moment; nothing of
 * that call ran, and usage's `info` at a turn's end already behaves this way
 * (server/client_processing.rs:143; server/client_lifecycle.rs:980, 2333, 2370, 2407).
 */
import type { JcodeClient } from "@1jehuang/jcode-sdk";
import type { HostPrompt, HostTurnDeps, HostTurnState } from "./host-turns.js";

/** How long an inferred busy state waits for a confirming frame before Jcode is asked. */
const INFERRED_BUSY_CHECK_MS = 1_500;
const INFERRED_BUSY_MAX_MS = 30_000;

type Host = Pick<HostTurnState, "client" | "sessionId" | "stopping" | "driving" | "turnActive" | "nativeTurn" | "nativeStateChanges">;

/** Follows the inferred busy state of `connected`. `inferred` starts the wait once the watcher set the
 *  seat busy on such a frame; `confirmed` ends it, as a phase, a status or a terminal does. When Jcode
 *  answers that no turn holds the session, or cannot be asked, the native turn is cleared and the seat
 *  drives what waited. */
export function followInferredBusy(
  connected: JcodeClient,
  host: Host,
  deps: Pick<HostTurnDeps, "publishInboundHealth" | "finishHostIdleTurn">,
): { inferred(): void; confirmed(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const confirmed = (): void => {
    generation++;
    clearTimeout(timer);
    timer = undefined;
  };
  const clear = (): void => {
    host.nativeStateChanges = (host.nativeStateChanges ?? 0) + 1;
    host.nativeTurn = false;
    if (!host.driving) host.turnActive = false;
    deps.publishInboundHealth();
    void deps.finishHostIdleTurn();
  };
  const arm = (delay: number): void => {
    const mine = generation;
    const changes = host.nativeStateChanges;
    const current = (): boolean => mine === generation && !host.stopping && connected === host.client &&
      host.nativeTurn === true && host.nativeStateChanges === changes && host.sessionId !== undefined;
    timer = setTimeout(() => {
      timer = undefined;
      if (!current()) return;
      if (typeof connected.supports !== "function" || !connected.supports("runtime_commands")) return clear();
      void sessionHeld(connected, host.sessionId!).then((held) => {
        if (!current()) return;
        if (held) arm(Math.min(delay * 2, INFERRED_BUSY_MAX_MS));
        else clear();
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
  };
}

/** Whether a turn holds `sessionId` now: Jcode refused `info` as busy. A request that failed is no
 *  answer, so the inference ends. */
async function sessionHeld(client: JcodeClient, sessionId: string): Promise<boolean> {
  try {
    // The SDK 1.1.0 request union predates `runtime_command`, which the bridge serves.
    const reply = (await client.request({ req: "runtime_command", session_id: sessionId, command: "info" } as unknown as Parameters<JcodeClient["request"]>[0])) as unknown as Record<string, unknown>;
    return reply.ev === "error" && /busy/i.test(String(reply.message ?? ""));
  } catch {
    return false;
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
