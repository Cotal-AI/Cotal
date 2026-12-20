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
import type { MeshAgent } from "@cotal-ai/connector-core";
import type { JcodeClient } from "@1jehuang/jcode-sdk";

type SteerHost = Pick<HostTurnState, "ownDaemon" | "sessionSteerChanged" | "sessionSteerHold" | "driving" | "turnActive" | "stopping">;
type GateHost = SteerHost & Pick<HostTurnState, "nativeTurn" | "hostRun" | "parkedPrompt" | "surfacedIds" | "unsettledLapsedDispatches" | "acceptanceSuspectUntilBridgeReplaced">;
type Prompt = NonNullable<HostTurnState["parkedPrompt"]>;
type ReplyHost = Pick<HostTurnState, "replyLost" | "client" | "acceptanceSuspectUntilBridgeReplaced">;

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

/** A stop begins: the seat takes no new steer, and waits at most {@link SESSION_STEER_STOP_MS} for
 *  requests already written, saying so when one is still unanswered. */
export async function beginStop(host: SteerHost): Promise<void> {
  host.stopping = true;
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
export function steerGate(host: GateHost, agent: Pick<MeshAgent, "releaseInFlight">, run: () => (prompt: Prompt) => Promise<void>) {
  const gaveBack = new WeakSet<object>();
  return {
    /** Called by `drive` once it holds `driving`: true when it must stop here. A hold ends the drive;
     *  an owner turn a hold gave back unsent runs now, as it was selected, and the drive waits for it. */
    async yieldDrive(): Promise<boolean> {
      if ((host.sessionSteerHold?.inFlight() ?? 0) > 0) {
        host.driving = false;
        return true;
      }
      const parked = host.parkedPrompt;
      if (!parked) return false;
      host.parkedPrompt = undefined;
      await run()(parked);
      return true;
    },
    held: (): boolean => (host.sessionSteerHold?.inFlight() ?? 0) > 0,
    /** Whether a queued message that waited at the dispatch gate may write now: its acceptance can
     *  be attributed, and no session steer took the hold meanwhile. */
    mayWrite: (): boolean => host.unsettledLapsedDispatches === 0 && !host.acceptanceSuspectUntilBridgeReplaced && (host.sessionSteerHold?.inFlight() ?? 0) === 0,
    turnBusy: (): boolean => host.nativeTurn === true || host.hostRun,
    /** A prompt that met a hold at the gate goes back unsent: its deliveries are released for the
     *  next selection, an owner turn waits in `parkedPrompt` for `drive`, the kickoff stays pending,
     *  and the turn state stays as the watcher has it. The hold's settle callback drives again. */
    giveBack(prompt: Prompt): void {
      gaveBack.add(prompt);
      agent.releaseInFlight(prompt.ids);
      host.surfacedIds = [];
      if (prompt.accepted) host.parkedPrompt = prompt;
      host.turnActive = host.nativeTurn === true;
      host.driving = false;
    },
    /** Whether `prompt` was given back, which ends its run with no turn end. */
    gaveBack: (prompt: object): boolean => gaveBack.delete(prompt),
  };
}

/** A session steer released with no reply retires its connection, as a lapsed acknowledgement does:
 *  the API connection is replaced over the same owned bridge and native session, and stays suspect
 *  until then, so the late reply cannot reach a later run. */
export function retireOnLostReply(host: ReplyHost, recover: (lost: JcodeClient, preserveInstance: boolean) => Promise<void>): void {
  host.replyLost = (lost) => {
    if (lost !== host.client) return;
    host.acceptanceSuspectUntilBridgeReplaced = true;
    void recover(lost, true);
  };
}
