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
 *  publisher that starts over reads records a second time, and an edge older than the last one, or with
 *  no readable time, says nothing about now, so it is left out. */
export function showConnectedTurns(agent: Pick<MeshAgent, "setStatus" | "setCondition">): (edge: ConnectedTurnEdge) => void {
  let latest = 0;
  // A write that fails is not repeated: the next edge states the status again.
  const write = (change: Promise<void>): void => void change.catch(() => {});
  write(agent.setStatus("working"));
  return ({ at, ended, failure }) => {
    if (!Number.isFinite(at) || at < latest) return;
    latest = at;
    // A start clears the failure itself: `setStatus` does so only after an `idle` that went out.
    if (failure || !ended) write(agent.setCondition(failure ?? null));
    write(agent.setStatus(ended ? "idle" : "working"));
  };
}
