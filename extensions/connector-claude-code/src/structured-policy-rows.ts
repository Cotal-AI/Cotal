import type { NativeRows, NativeScope } from "@cotal-ai/core";
import { record } from "./structured-transport.js";

const MAX_ROWS = 512;
const BUILTIN_TOOLS = new Set([
  "Agent", "AskUserQuestion", "Bash", "Edit", "EnterPlanMode", "EnterWorktree", "ExitPlanMode", "ExitWorktree",
  "Glob", "Grep", "NotebookEdit", "Read", "Skill", "TaskCreate", "TaskGet", "TaskList", "TaskStop", "TaskUpdate",
  "ToolSearch", "WebFetch", "WebSearch", "Write",
]);

function scopeOf(value: unknown): NativeScope {
  switch (value) {
    case "userSettings": return "profile";
    case "projectSettings": case "localSettings": return "project";
    case "flagSettings": return "session";
    default: throw new Error("Claude Code reported a policy source this connector cannot place.");
  }
}

function entries(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_ROWS) throw new Error("Claude Code did not report a bounded policy list.");
  return value;
}

function subjectOf(rule: string): string {
  if (rule.startsWith("mcp__")) return "MCP tool";
  const tool = rule.split("(", 1)[0]!;
  return BUILTIN_TOOLS.has(tool) ? tool : "Tool pattern";
}

/** Report each known rule's effect and tool label without exposing its matcher. */
export function claudeRuleRows(reply: Record<string, unknown>, idOf: (key: string) => string): NativeRows["rules"][] {
  const rows = new Map<string, NativeRows["rules"]>();
  for (const raw of entries(record(reply.state)?.rules)) {
    const { behavior, rule, source } = record(raw) ?? {};
    if ((behavior !== "allow" && behavior !== "ask" && behavior !== "deny") || typeof rule !== "string" || !rule || rule.length > 1024) {
      throw new Error("Claude Code reported an invalid permission rule.");
    }
    const scope = source === "cliArg" ? "session" : scopeOf(source);
    const id = idOf(JSON.stringify([source, behavior, rule]));
    const subject = subjectOf(rule);
    rows.set(id, { id, title: subject, scope, effect: behavior, subject, editable: false, actions: [],
      ...(rule !== subject && { description: "Rule details are hidden." }) });
  }
  return [...rows.values()].sort(byId);
}

/** Report configured hook events and scopes without exposing matchers or handlers. */
export function claudeHookRows(reply: Record<string, unknown>, idOf: (key: string) => string): NativeRows["hooks"][] {
  const seen = new Map<string, number>();
  return entries(reply.hooks).map((raw): NativeRows["hooks"] => {
    const { event, source } = record(raw) ?? {};
    if (typeof event !== "string" || !/^[A-Z][A-Za-z]{0,79}$/.test(event) || /[\r\n]/.test(event)) {
      throw new Error("Claude Code reported an invalid hook event.");
    }
    const scope = scopeOf(source);
    const key = JSON.stringify([source, event]);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return { id: idOf(`${key}:${count}`), title: `${event} hook`, scope, event, editable: false, actions: [] };
  }).sort(byId);
}

function byId(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
