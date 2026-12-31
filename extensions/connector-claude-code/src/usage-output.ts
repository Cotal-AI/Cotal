import type { AgentUsage } from "@cotal-ai/connector-core";

/** What `/context` answers for a Claude Code conversation: the session's context and cost totals.
 *  A structured seat and an interactive one say it in the same words. */
export function usageOutput(usage: AgentUsage): string {
  const rows = [usage.context && `Context: ${usage.context.used} of ${usage.context.size} tokens`, usage.cost && `Cost: ${usage.cost.amount} ${usage.cost.currency}`];
  return rows.filter(Boolean).join("\n") || "Claude Code has not reported usage.";
}
