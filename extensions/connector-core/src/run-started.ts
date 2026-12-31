// The sentence `cotal_run start` answers with, and the one reader of it.
//
// Cotal's own tools publish no payload (SPEC 13.19), so the emitter learns which run a `cotal_run`
// call started from that call's result as the harness recorded it, and publishes only the run id
// (`cotal.runStarted`). The writer and the reader live here together so the sentence cannot change
// under the reader. The reader runs only on a result of a call the emitter classified as `cotal_run`
// by tool identity, never on other tools' text. The event's closed shape is kept here too, so
// `agui.ts` stays the gate and this module the vocabulary of that one event.
import type { CustomEvent } from "@ag-ui/core";
import { AGUI_EVENT_TYPE } from "@cotal-ai/core";

/** The name of the run reference a started `cotal_run` call leaves on the plane. */
export const RUN_STARTED_EVENT = "cotal.runStarted";

/** A run id as the Manager mints it: `run-` and 32 lowercase hex digits. */
export const RUN_ID_PATTERN = /^run-[0-9a-f]{32}$/;

/** The answer to a `cotal_run` start the Manager accepted. */
export function runStartedText(runId: string, instance?: string): string {
  return `Started run ${runId} on the manager. It runs there until it completes or is held; cotal_run(verb="status", runId="${runId}"${instance ? `, instance="${instance}"` : ""}) follows its steps, and an open checkpoint is answered with verb="answer"${instance ? ` on instance="${instance}"` : ""}.`;
}

// The sentence's head up to the status call's run id. A harness may record the result as the text
// itself or as JSON holding it (jcode keeps the MCP content array), so a quote may be escaped once.
const STARTED = /Started run (run-[0-9a-f]{32}) on the manager\. It runs there until it completes or is held; cotal_run\(verb=\\?"status\\?", runId=\\?"(run-[0-9a-f]{32})\\?"/g;

/**
 * The run a `cotal_run` result says it started, or `undefined`. The sentence names the run twice,
 * and both must agree; a result naming more than one run names none, because a start starts one.
 */
export function runStartedIn(content: unknown): string | undefined {
  if (typeof content !== "string") return undefined;
  const ids = new Set<string>();
  for (const m of content.matchAll(STARTED)) {
    if (m[1] !== m[2]) return undefined;
    ids.add(m[1]!);
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

/**
 * The run reference for one `cotal_run` call that started a run: which call, and which run. It
 * carries no endpoint, no Manager instance and nothing else the tool returned. The emitter writes it
 * beside the call's result, at the result's timestamp; a mapper never does (SPEC 13.19).
 */
export function runStartedReference(o: { toolCallId: string; runId: string; timestamp?: number }): CustomEvent {
  return {
    type: AGUI_EVENT_TYPE.CUSTOM,
    name: RUN_STARTED_EVENT,
    value: { toolCallId: o.toolCallId, runId: o.runId },
    ...(o.timestamp !== undefined ? { timestamp: o.timestamp } : {}),
  } as CustomEvent;
}

/**
 * Where a {@link RUN_STARTED_EVENT} reference's `value` leaves its closed shape, relative to the
 * event, or `undefined` when it is exactly `{ toolCallId, runId }` with a non-empty call id and a
 * run id of the Manager's grammar. An extra key is named (`value.<key>`); anything else answers
 * `value`.
 */
export function runStartedValueDefect(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "value";
  for (const key of Object.keys(value)) if (key !== "toolCallId" && key !== "runId") return `value.${key}`;
  const v = value as { toolCallId?: unknown; runId?: unknown };
  if (typeof v.toolCallId !== "string" || v.toolCallId.length === 0) return "value";
  if (typeof v.runId !== "string" || !RUN_ID_PATTERN.test(v.runId)) return "value";
  return undefined;
}

/** Why a {@link RUN_STARTED_EVENT} is not the closed run reference, as a sentence, or `undefined`
 *  when it is. Like the result marker, it never carries `rawEvent`. */
export function runStartedEventDefect(e: { value?: unknown; rawEvent?: unknown }): string | undefined {
  if ("rawEvent" in e) return "carries rawEvent, which the run reference never does";
  const defect = runStartedValueDefect(e.value);
  if (defect === undefined) return undefined;
  return defect === "value"
    ? "value is not { toolCallId: string, runId: run-<32 hex> }"
    : `${defect} is not a key the run reference's value carries`;
}

/** A {@link RUN_STARTED_EVENT} reference's `value` when it has the closed shape, or `undefined`. The
 *  closed schema and the text renderer both read the reference through this one rule. */
export function runStartedValue(value: unknown): { toolCallId: string; runId: string } | undefined {
  if (runStartedValueDefect(value) !== undefined) return undefined;
  const v = value as { toolCallId: string; runId: string };
  return { toolCallId: v.toolCallId, runId: v.runId };
}
