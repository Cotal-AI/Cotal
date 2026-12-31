---
name: cstack-design-change
description: "Design a Cotal interface, protocol, state model, ownership boundary, or product behavior before an implementation crosses that boundary."
---

# Design change

**Use by:** Technical lead or designer, for a meaningful design change; not needed for a small proven local fix.

## Workflow

1. Read current decisions before designing. For Cotal wire behavior, the normative SPEC wins over implementation; a newer note cannot supersede a higher-authority rule or explicit hold. Name the user outcome, source of truth, state owner, callers, and the invariants the existing system must retain.
2. Compare credible options, including reuse of a capability that already exists. Prefer one authoritative state model over duplicated flags and competing interpretations. Call out what the simplest option cannot do.
3. Specify success, refusal, unknown, retry, concurrency and recovery behavior where relevant. Test the premise causing repeated failures before adding another fallback. Put an invariant in types, storage or the authoritative service if prose cannot enforce it.
4. For public contracts, permission boundaries, incompatible migration or an explicit design hold, separate reversible investigation from implementation; proceed only with explicit authority. Give the decision owner the smallest real choice, tradeoff and recommendation.
5. Write the acceptance cases on the actual user surface, including a failure or denial when applicable. Preserve scope; a proposal is not deployment authority.

## After finishing, clean up

Finished, failed or cancelled: save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, clean up anything else no longer needed, and check nothing is left behind. Make sure your direct reports cleaned up, as each lead does for its own; once a report has stopped and saved its work, remove any disposable leftovers it missed. Leave shared files and live work alone.

## Return

Chosen or proposed design, rejected alternatives, explicit approvals still needed, smallest useful slice and proof plan.
