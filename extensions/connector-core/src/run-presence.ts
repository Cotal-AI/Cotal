import type { PresenceCondition } from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";
import { AGUI_EVENT_TYPE, type AguiEvent } from "./agui.js";

/** The presence of a chat a person connected, taken from the turns in the app's own record of it. The app
 *  tells the connection nothing when a turn begins or ends, so the record its activity is published from
 *  is the only source.
 *
 *  Pass each mapped record's events. A publisher that starts over reads records a second time, and an
 *  edge older than the last one says nothing about now, so it is left out. */
export function presenceFromRuns(agent: Pick<MeshAgent, "setStatus" | "setCondition">): (events: readonly AguiEvent[], failure?: PresenceCondition) => void {
  let latest = 0;
  // A write that fails is not repeated: the next turn's edge states the status again.
  const write = (change: Promise<void>): void => void change.catch(() => {});
  return (events, failure) => {
    for (const { type, timestamp } of events) {
      const started = type === AGUI_EVENT_TYPE.RUN_STARTED;
      if (!started && type !== AGUI_EVENT_TYPE.RUN_FINISHED && type !== AGUI_EVENT_TYPE.RUN_ERROR) continue;
      if (timestamp === undefined || timestamp < latest) continue;
      latest = timestamp;
      if (failure && !started) write(agent.setCondition(failure));
      write(agent.setStatus(started ? "working" : "idle"));
    }
  };
}
