import type { HookEvent, MeshAgent } from "@cotal-ai/connector-core";
import { createClaudePrompts, observePromptHook, permissionHooks, type ToolCallKey } from "./prompts.js";
import type { PersonalHookHandler } from "./personal-hook-server.js";

const DIGEST = /^[0-9a-f]{64}$/;

function personalBatch(event: HookEvent): ToolCallKey[] {
  const batch = event.cotal_prompt_batch;
  if (!Array.isArray(batch) || batch.length > 256) return [];
  return batch.filter((call: ToolCallKey | undefined): call is ToolCallKey =>
    typeof call?.tool === "string" && call.tool.length <= 256 && typeof call.digest === "string" && DIGEST.test(call.digest) &&
    (call.result === undefined || typeof call.result === "string" && DIGEST.test(call.result)));
}

export function createPersonalPrompts(agent: MeshAgent, warn: (message: string) => void) {
  const prompts = createClaudePrompts({ desk: () => agent.connected ? agent.prompts : undefined, warn });
  const permission = permissionHooks(prompts, warn);
  const handle: PersonalHookHandler = async (event, ctx, handoff) => {
    switch (event.hook_event_name) {
      case "CotalPromptRoute": return { ok: !handoff && agent.connected && agent.prompts !== undefined };
      case "PermissionRequest": return handoff ? permission.held(event, ctx.signal) : {};
      default: observePromptHook(prompts, event, personalBatch); return {};
    }
  };
  return { handle, onReply: permission.onReply, close: prompts.sessionEnd };
}
