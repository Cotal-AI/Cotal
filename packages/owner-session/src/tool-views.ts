/**
 * A tool call's view (SPEC 13.19): how one call reads to a person, as its seat published it with the
 * call's arguments on the payload rail. A UI draws the call from it without knowing the harness.
 *
 * A view is advisory display data. A call with no view, or with one outside the closed shape, is
 * shown from its name, arguments and result, and so is every call from a seat on an older version
 * or retained from before views.
 */
import { isToolView, type ToolView } from "@cotal-ai/core/agent-contract";
import type { AguiEventLike, SessionFrame } from "./frames.js";

/** The view on one event: a `TOOL_CALL_ARGS` event's `cotal.view` when it is a valid view, else
 *  undefined. Any other event carries none. */
export function toolViewOf(event: AguiEventLike): ToolView | undefined {
  if (event.type !== "TOOL_CALL_ARGS") return undefined;
  const cotal = event.cotal;
  const view = typeof cotal === "object" && cotal !== null ? (cotal as { view?: unknown }).view : undefined;
  return isToolView(view) ? view : undefined;
}

/** The views in a transcript, by tool call id. Only payload frames carry them. A later view for the
 *  same call replaces an earlier one. */
export function toolViews(frames: readonly SessionFrame[]): Map<string, ToolView> {
  const views = new Map<string, ToolView>();
  for (const frame of frames) {
    if (frame.plane !== "payloads") continue;
    for (const event of frame.events) {
      const view = toolViewOf(event);
      if (view && typeof event.toolCallId === "string") views.set(event.toolCallId, view);
    }
  }
  return views;
}
