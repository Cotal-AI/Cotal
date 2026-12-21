/**
 * How a Jcode host seat follows its `session-steer` requests: the check of the daemon on the bridge's
 * socket, set at each launch; the hold an unanswered request keeps on the seat; and the wait a stop
 * gives those requests. Kept apart from the host and its turn closures, which call these at their
 * boundaries.
 */
import { jcodeDaemonCheck } from "./daemon-peer.js";
import type { HostTurnState } from "./host-turns.js";
import type { ProcessIdentity } from "./private-lifecycle.js";
import { SESSION_STEER_STOP_MS } from "./session-steer.js";
import { writeJcodeDiagnostic } from "./startup-diagnostics.js";
import { CommandRefused, type MeshAgent } from "@cotal-ai/connector-core";
import type { JcodeClient } from "@1jehuang/jcode-sdk";

type SteerHost = Pick<HostTurnState, "ownDaemon" | "sessionSteerChanged" | "sessionSteerHold" | "driving" | "turnActive" | "stopping">;
type GateHost = SteerHost & Pick<HostTurnState, "nativeTurn" | "hostRun" | "parkedPrompt" | "surfacedIds" | "unsettledLapsedDispatches" | "acceptanceSuspectUntilBridgeReplaced" | "reconnecting" | "client" | "briefed">;
type Prompt = NonNullable<HostTurnState["parkedPrompt"]>;
type ReplyHost = Pick<HostTurnState, "replyLost" | "client" | "acceptanceSuspectUntilBridgeReplaced" | "bridgeRecoveryUsed" | "stopping" | "reconnecting">;

/** An owner turn the seat's stop reached before Jcode took it: refused, with nothing sent. */
export const stoppedBeforeTurn = (): CommandRefused =>
  new CommandRefused("failed-precondition", "the seat stopped before Jcode took the turn; nothing was sent");

/** Set the daemon check for the launch whose bridge is `bridge`, and return that bridge. The process
 *  on `socket` must carry `identity` and run a served release itself. Its first release read starts
 *  now, and presence follows when it finishes. */
export function armDaemonCheck(host: SteerHost, socket: string, bridge: ProcessIdentity, identity: string): ProcessIdentity {
  const daemon = jcodeDaemonCheck({ socket, bridge, identity, changed: () => host.sessionSteerChanged?.() });
  host.ownDaemon = daemon;
  void daemon.prime(2_000);
  return bridge;
}

/** The seat is busy: a turn owns the provider, or a session steer the bridge has not answered holds
 *  it, so queued work waits. */
export const seatBusy = (host: SteerHost): boolean => host.driving || host.turnActive || (host.sessionSteerHold?.inFlight() ?? 0) > 0;

/** A stop begins: the seat takes no new steer, refuses an owner turn a hold gave back with nothing
 *  sent, and waits at most {@link SESSION_STEER_STOP_MS} for requests already written, saying so
 *  when one is still unanswered. */
export async function beginStop(host: SteerHost & Pick<HostTurnState, "parkedPrompt">): Promise<void> {
  host.stopping = true;
  const parked = host.parkedPrompt;
  host.parkedPrompt = undefined;
  parked?.accepted?.(stoppedBeforeTurn());
  if (await host.sessionSteerHold?.settled(SESSION_STEER_STOP_MS) === false)
    writeJcodeDiagnostic("[cotal-jcode] a session steer was still unanswered at shutdown\n");
}

/** Each request written or settled tells presence and runs `redrive`, which drives again when the
 *  seat is free and work is owed. Returns `redrive`, which a released session runs too. */
export function followSteerHold(host: SteerHost, publish: () => void, redrive: () => void): () => void {
  host.sessionSteerHold?.onChange(() => {
    publish();
    redrive();
  });
  return redrive;
}

/** The turn closures' view of the hold. `held` is a session steer the bridge has not answered.
 *  `turnBusy` is a native turn that runs: the watcher's report, or a host run whose `run()` was
 *  dispatched. Only that takes the automatic steer; with a hold alone, its items wait for the hold's
 *  settle callback to drive them. Every send that waited at the dispatch gate checks `held` there
 *  and writes nothing when it is set. */
export function steerGate(host: GateHost, agent: Pick<MeshAgent, "releaseInFlight">, run: () => (prompt: Prompt) => Promise<void>, redrive: () => void) {
  const gaveBack = new WeakSet<object>();
  const held = (): boolean => (host.sessionSteerHold?.inFlight() ?? 0) > 0;
  return {
    /** Whether a send that waited at the dispatch gate must go back unsent now: a steer holds the
     *  seat, the connection is being replaced, the client is not `client`, or a native turn runs. Each
     *  of these `drive` also refuses at its head, so the redrive that follows waits for its own wake.
     *  A suspect client is not one: a host run keeps its `attributable` handling for that. */
    blocked: (client: unknown): boolean => held() || host.reconnecting || host.client !== client || host.nativeTurn === true,
    /** Called by `drive` once it holds `driving`: false when it goes on, at once. A hold ends the
     *  drive (true); an owner turn a hold gave back unsent runs now, as it was selected, and the drive
     *  waits for that run. The usual answer is synchronous, so a drive with nothing parked takes no
     *  extra turn of the event loop. */
    yieldDrive(): boolean | Promise<void> {
      if (held()) {
        host.driving = false;
        return true;
      }
      const parked = host.parkedPrompt;
      if (!parked) return false;
      host.parkedPrompt = undefined;
      return run()(parked);
    },
    held,
    /** The seat's first turn opens with its channel briefing. Says whether this prompt carries it,
     *  so a prompt given back unsent leaves the briefing owed. */
    brief(parts: string[], briefing: () => string | undefined): { briefing?: true } {
      if (host.briefed) return {};
      host.briefed = true;
      const text = briefing();
      if (text) parts.unshift(text);
      return { briefing: true };
    },
    /** Whether a queued message that waited at the dispatch gate may write now: its acceptance can
     *  be attributed, and no session steer took the hold meanwhile. */
    mayWrite: (): boolean => host.unsettledLapsedDispatches === 0 && !host.acceptanceSuspectUntilBridgeReplaced && (host.sessionSteerHold?.inFlight() ?? 0) === 0,
    turnBusy: (): boolean => host.nativeTurn === true || host.hostRun,
    /** A prompt that met a hold at the gate, or that `refusal` stopped before its send, goes back
     *  unsent: its own deliveries are released for the next selection, an owner turn waits in
     *  `parkedPrompt` for `drive` (or gets its refusal), the kickoff stays pending, and the turn state
     *  stays as the watcher has it. No run is closed and no turn failure counted; the native turn's
     *  ledger is not touched. The hold's settle callback drives again. */
    giveBack(prompt: Prompt, refusal?: Error): void {
      gaveBack.add(prompt);
      agent.releaseInFlight(prompt.ids);
      // Only this prompt's own ids: a delivery a native turn promoted meanwhile is that turn's, and
      // its boundary acks it.
      const own = new Set(prompt.ids);
      host.surfacedIds = host.surfacedIds.filter((id) => !own.has(id));
      // A parked owner turn keeps its composed text, briefing included; a prompt composed again, or
      // refused, leaves the briefing owed. A stopping seat parks nothing.
      if (prompt.accepted && !refusal && !host.stopping) host.parkedPrompt = prompt;
      else {
        prompt.accepted?.(refusal ?? stoppedBeforeTurn());
        if (prompt.briefing) host.briefed = false;
      }
      host.turnActive = host.nativeTurn === true;
      host.driving = false;
      // The hold may have ended between the gate's answer and here, when its own redrive saw this
      // drive and skipped. Drive again so the prompt never loses its wake; `drive` checks the seat.
      if (!held()) redrive();
    },

    /** Whether `prompt` was given back, which ends its run with no turn end. */
    gaveBack: (prompt: object): boolean => gaveBack.delete(prompt),
  };
}

/** A session steer released with no reply, or a busy probe's `info` that timed out or got a reply
 *  that says nothing about the session, retires its connection, as a lapsed acknowledgement does: the
 *  API connection is replaced over the same owned bridge and native session, and stays suspect until
 *  then, so the late reply cannot reach a later run. */
export function retireOnLostReply(
  host: ReplyHost,
  recover: (lost: JcodeClient, preserveInstance: boolean) => Promise<void>,
  end: () => Promise<void>,
): void {
  host.replyLost = (lost) => {
    // A recovery already retiring this connection answers every reply lost on it.
    if (lost !== host.client || host.stopping || host.reconnecting) return;
    host.acceptanceSuspectUntilBridgeReplaced = true;
    // After the one recovery is spent, that client is not trusted for `run()`: the seat
    // ends, as a second bridge close does, and its private tree stops like every other seat exit.
    if (host.bridgeRecoveryUsed) {
      writeJcodeDiagnostic("[cotal-jcode] a request's reply was lost or unreadable after the one connection recovery; ending the seat as a second bridge close does\n");
      void end();
      return;
    }
    void recover(lost, true);
  };
}
