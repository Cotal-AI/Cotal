/** The delegation paragraph, shared by the `cotal_spawn` description and the briefing so the two say the
 *  same thing. The briefing drops any sentence that names a `cotal_*` tool the session lacks, so a session
 *  without spawn or run still reads the sentences that name neither. It has no imports so both can load it. */
export const DELEGATION_GUIDANCE =
  "Others can see, steer and pick up the work of a Cotal peer, but not the work of a private subagent that your harness runs inside your own turn. " +
  "When you start a peer with cotal_spawn, persona.description is what others read about it: one or two lines about what the agent owns, what to send it and who supervises it if applicable. " +
  "A workflow started with cotal_run keeps its handoffs, waits and approval steps, and resumes where it stopped.";
