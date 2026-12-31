// The tool result marker, as the browser reads it.
//
// A connector publishes `CUSTOM cotal.toolResult { toolCallId, isError? }` beside each tool result
// the event plane drops. It carries a call id and, when the harness said, whether the call failed,
// and no tool input or output. The name is restated here because the client imports nothing from `@cotal-ai/*` at runtime.
// It lives in its own module so the session fold can read it without loading `aguiFrame.ts`, which
// registers a part renderer on import.
//
// The shape rule matches `toolResultValue` in connector-core's `agui.ts`, which its closed schema and
// `agui-render.ts` both use: a plain object with a string
// `toolCallId`, an optional boolean `isError` and no other key. Anything else is not a marker a
// reader may trust, so it is drawn as the plain custom event it is.

/** The name of the content-free tool result marker. */
export const TOOL_RESULT_EVENT = "cotal.toolResult";

/** The name of the run reference beside a `cotal_run` call that started a run. */
export const RUN_STARTED_EVENT = "cotal.runStarted";

/** The marker an event carries, or `undefined` when it is not a `cotal.toolResult` CUSTOM of the
 *  closed shape. */
export function toolResultOf(e: unknown): { toolCallId: string; isError?: boolean } | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  const ev = e as { type?: unknown; name?: unknown; value?: unknown };
  if (ev.type !== "CUSTOM" || ev.name !== TOOL_RESULT_EVENT) return undefined;
  const value = ev.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.some((k) => k !== "toolCallId" && k !== "isError")) return undefined;
  const v = value as { toolCallId?: unknown; isError?: unknown };
  if (typeof v.toolCallId !== "string" || ("isError" in v && typeof v.isError !== "boolean")) return undefined;
  return { toolCallId: v.toolCallId, ...(typeof v.isError === "boolean" ? { isError: v.isError } : {}) };
}

/** The run reference an event carries, or `undefined` when it is not a `cotal.runStarted` CUSTOM of
 *  the closed shape `{ toolCallId, runId }`. The rule matches `runStartedValue` in connector-core's
 *  `agui.ts`: a non-empty call id, a run id of `run-` and 32 lowercase hex digits, and no other key. */
export function runStartedOf(e: unknown): { toolCallId: string; runId: string } | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  const ev = e as { type?: unknown; name?: unknown; value?: unknown };
  if (ev.type !== "CUSTOM" || ev.name !== RUN_STARTED_EVENT) return undefined;
  const value = ev.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (Object.keys(value).some((k) => k !== "toolCallId" && k !== "runId")) return undefined;
  const v = value as { toolCallId?: unknown; runId?: unknown };
  if (typeof v.toolCallId !== "string" || v.toolCallId.length === 0) return undefined;
  if (typeof v.runId !== "string" || !/^run-[0-9a-f]{32}$/.test(v.runId)) return undefined;
  return { toolCallId: v.toolCallId, runId: v.runId };
}
