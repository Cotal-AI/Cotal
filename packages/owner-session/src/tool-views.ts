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

/** The key of one tool call in a transcript: its thread, its run and its call id. A harness may reuse
 *  a call id in another run, so the id alone does not name one call. */
export function toolCallKey(call: { readonly threadId: string; readonly runId: string; readonly toolCallId: string }): string {
  return JSON.stringify([call.threadId, call.runId, call.toolCallId]);
}

/** The views in a transcript, by {@link toolCallKey}: one per call, so two runs that reuse a call id
 *  each keep their own. Only payload frames carry them. A later view for the same call replaces an
 *  earlier one. Look a call up with {@link toolViewFor}. */
export function toolViews(frames: readonly SessionFrame[]): Map<string, ToolView> {
  const views = new Map<string, ToolView>();
  for (const frame of frames) {
    if (frame.plane !== "payloads") continue;
    for (const event of frame.events) {
      const view = toolViewOf(event);
      if (view && typeof event.toolCallId === "string") views.set(toolCallKey({ threadId: frame.threadId, runId: frame.runId, toolCallId: event.toolCallId }), view);
    }
  }
  return views;
}

/** The view of one call, from the map {@link toolViews} built. */
export function toolViewFor(views: ReadonlyMap<string, ToolView>, call: { readonly threadId: string; readonly runId: string; readonly toolCallId: string }): ToolView | undefined {
  return views.get(toolCallKey(call));
}
