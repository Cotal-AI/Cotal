/**
 * What both ends of a tool permission build: the hook output Claude Code applies, and the digest
 * that names the call a decision answers.
 *
 * A session Cotal launched builds the output in this process, where the prompt module answers the
 * held hook. A linked conversation builds it in the hook process, from the closed decision shape
 * its host sent over that session's control endpoint, and the digest is what lets the hook tell
 * that the decision answers the call it is holding. The hook process cannot import the prompt
 * module, which loads the core barrel, so both shapes live on their own here.
 *
 * A `PermissionRequest` names no call. The `PreToolUse` right before it does, with the same name and
 * input, and the `PostToolBatch` after it names the calls that are over. {@link callFacts} is what the
 * prompt module needs of those two.
 */
import { createHash } from "node:crypto";

/** Claude's hook output for one `PermissionRequest` decision. */
export const permissionDecision = (decision: Record<string, unknown>): Record<string, unknown> => ({
  hookSpecificOutput: { hookEventName: "PermissionRequest", decision },
});

/** The digest of one call: its tool name and the input Claude sent with it. Both ends compute it
 *  over the same parsed event, so the same call gives the same bytes on either side. */
export function callDigest(tool: string, input: unknown): string {
  return createHash("sha256").update(JSON.stringify([tool, input])).digest("hex");
}

/** What an event says about Claude's calls: one that begins, or the ones that are over. Ids and a
 *  digest, never a tool's name, input or result. */
export interface CallFacts {
  begun?: { id: string; digest: string };
  finished?: string[];
}

/** The most finished calls one event names. A call past it counts as unfinished, which closes nothing. */
const FINISHED_MAX = 100;

export function callFacts(ev: Record<string, unknown>): CallFacts {
  if (ev.hook_event_name === "PreToolUse" && typeof ev.tool_use_id === "string" && typeof ev.tool_name === "string")
    return { begun: { id: ev.tool_use_id, digest: callDigest(ev.tool_name, ev.tool_input) } };
  if (ev.hook_event_name !== "PostToolBatch" || !Array.isArray(ev.tool_calls)) return {};
  const ids = ev.tool_calls.map((call: { tool_use_id?: unknown } | null) => call?.tool_use_id);
  return { finished: ids.filter((id): id is string => typeof id === "string").slice(0, FINISHED_MAX) };
}

/** The same facts as another process sent them, or nothing when they have another shape. */
export function readCallFacts(value: unknown): CallFacts {
  const { begun, finished } = (value ?? {}) as { begun?: { id?: unknown; digest?: unknown }; finished?: unknown };
  return {
    ...(typeof begun?.id === "string" && typeof begun.digest === "string" ? { begun: { id: begun.id, digest: begun.digest } } : {}),
    ...(Array.isArray(finished) && finished.every((id) => typeof id === "string") ? { finished: finished as string[] } : {}),
  };
}
