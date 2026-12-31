import type { PresenceCondition } from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";

/** Where a connected chat's own record says one of its turns started or ended. */
export interface ConnectedTurnEdge {
  /** When the app recorded it, in milliseconds. */
  at: number;
  ended: boolean;
  /** Why the turn failed, on an end alone. */
  failure?: PresenceCondition;
}

/** Shows the turns of a chat a person connected in its presence, for an app that tells the connection
 *  nothing when a turn starts or ends. Call it when the chat connects: the call that connects it is part
 *  of a turn, so it shows as working from there. Then pass each edge the app's record holds. A
 *  publisher that starts over reads records a second time, and an edge older than the last one says
 *  nothing about now, so it is left out. One with no readable time is taken as being as old as the last. */
export function showConnectedTurns(agent: Pick<MeshAgent, "setStatus" | "setCondition" | "on">): (edge: ConnectedTurnEdge) => void {
  let last: ConnectedTurnEdge = { at: 0, ended: false };
  let missed = false;
  const write = (change: Promise<void>): void => void change.catch(() => { missed = true; });
  const show = ({ ended, failure }: ConnectedTurnEdge): void => {
    missed = false;
    // A start clears the failure itself: `setStatus` does so only after an `idle` that went out.
    if (failure || !ended) write(agent.setCondition(failure ?? null));
    write(agent.setStatus(ended ? "idle" : "working"));
  };
  // A publisher may read an edge only once, so one the mesh did not take is shown again when the mesh is back.
  agent.on("connection", ({ connected }: { connected: boolean }) => { if (connected && missed) show(last); });
  write(agent.setStatus("working"));
  return (edge) => {
    const at = Number.isFinite(edge.at) ? edge.at : last.at;
    if (at < last.at) return;
    last = { ...edge, at };
    show(edge);
  };
}
