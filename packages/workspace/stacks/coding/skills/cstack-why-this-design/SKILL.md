---
name: cstack-why-this-design
description: "Recover the rationale and binding decisions behind Cotal behavior before changing a design or explaining an architectural tradeoff."
---

# Why this design

**Use by:** Designer, maintainer or reviewer, when code shows what happens but not why.

## Workflow

1. Start with the user’s latest instruction and dated decision record. Follow linked design notes, issues, PR discussion and commits in order. A Ready status does not override a written hold.
2. Separate explicit user decisions, approved constraints, team conventions and your own inferences. Identify superseded rules and unresolved decisions. When a note is relayed, verify the underlying record before attributing it.
3. List the alternatives previously considered and the condition that tipped the choice. If today’s constraints differ, identify which assumption changed; don’t establish a new decision by writing it into a summary.
4. Use source as proof of present behavior, not as proof of intent. Keep private transcripts and unrelated personnel material out of the handoff.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Decision brief: behavior, rationale, current binding constraints, superseded items, open questions and links.
