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

type SteerHost = Pick<HostTurnState, "ownDaemon" | "sessionSteerChanged" | "sessionSteerHold" | "driving" | "turnActive" | "stopping">;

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
