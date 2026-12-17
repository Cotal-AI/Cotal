/** The delegation paragraph, shared by the `cotal_spawn` description and the briefing so the two say the
 *  same thing. The briefing drops any sentence that names a `cotal_*` tool the session lacks, so a session
 *  without spawn or run still reads the sentences that name neither. It has no imports so both can load it. */
export const DELEGATION_GUIDANCE =
  "When you delegate work that someone needs to see, steer, or pick up later, use a Cotal peer. " +
  "Contact an existing peer or start one with cotal_spawn, setting persona.description to one or two lines about what the agent owns, what to send it and who supervises it if applicable. " +
  "For a workflow with handoffs, waits, or approval steps, use cotal_run so it can resume where it stopped. " +
  "Keep private subagents for scratch work inside your own turn. " +
  "If you lack spawn or run, say what's missing instead of silently switching to a private helper.";
