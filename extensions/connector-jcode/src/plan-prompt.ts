/** Build Jcode's native `/plan [goal]` prompt (`crates/jcode-tui/src/tui/app/commands_plan.rs`). */
export function buildJcodePlanPrompt(goal?: string): string {
  const trimmed = goal?.trim();
  const goalLine = trimmed
    ? `Goal: ${trimmed}\n\n`
    : "Goal: produce a plan for the task or request currently in focus in this session. If the goal is ambiguous, infer the most useful interpretation from the recent conversation and repo state, and state your assumption.\n\n";
  return (
    "You are entering planning mode.\n\n" +
    goalLine +
    "Your job is to produce a clear, concrete, actionable plan. Do NOT implement anything yet: do not edit files, write patches, or change git state. You may freely read, search, run read-only commands, and analyze the codebase so the plan is grounded in how things actually work.\n\n" +
    "When the plan is ready, present it directly in your reply inside a fenced code block whose language is `plan` (```plan ... ```). The UI renders that block as a dedicated plan card. Structure the plan inside the block with these sections: a top-level `# <short plan title>` heading, then Goal, Scope / affected areas, Approach (concrete ordered steps), Validation (how each part will be verified), and Open questions / decisions.\n\n" +
    "Keep it tight and high-signal. Avoid speculative rewrites and busywork. After presenting the plan card, stop and wait for the user. Do not start implementing.\n\n" +
    "Only once the user approves, use the `todo` tool to turn the plan into an executable todo list and then begin the work."
  );
}
