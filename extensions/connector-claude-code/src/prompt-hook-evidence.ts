import { createHash } from "node:crypto";
import { canonicalJson } from "@cotal-ai/core/canonical-json";
import type { HookEvent } from "@cotal-ai/connector-core";
import type { Scope, ToolCallKey } from "./prompts.js";

export const scopeOf = (event: HookEvent): Scope => typeof event.agent_id === "string" && event.agent_id ? event.agent_id : undefined;
export const evidenceDigest = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Batch evidence carries one canonical input digest and, when available, a result digest per call. */
export function toolCalls(event: HookEvent): ToolCallKey[] {
  if (!Array.isArray(event.tool_calls)) return [];
  return event.tool_calls.flatMap((call: { tool_name?: unknown; tool_input?: unknown; tool_response?: unknown } | null) => {
    if (typeof call?.tool_name !== "string") return [];
    try {
      const digest = evidenceDigest(canonicalJson(call.tool_input));
      return [{ tool: call.tool_name, digest, ...(typeof call.tool_response === "string" ? { result: evidenceDigest(call.tool_response) } : {}) }];
    } catch { return []; }
  });
}
