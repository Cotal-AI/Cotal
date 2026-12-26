---
name: design-a-change
description: "Design an interface, data model, ownership boundary or product behavior before anyone builds it. Use when a change crosses such a boundary, not for a small local fix."
---

# Design a change

**Use this when** a change affects how parts work together, what is stored, who owns something or what
users experience. A small fix with a proven cause does not need it.

## Steps

1. **Read the decisions that already count.** If the project has a binding specification, it stands
   above the code. A newer note does not replace a rule of higher rank or a clear hold. Name the result
   for the user, the source of truth, the owner of the state, the callers, and what must stay true.
2. **Compare real options,** including one that uses what already exists. Prefer one clear state over
   several flags with competing meanings. Say what the simplest option cannot do.
3. **Describe what happens in each case that matters:** success, refusal, unknown result, repetition,
   two at the same time, and recovery. If something fails again and again, check the assumption behind
   it before you add another way around it. If a text cannot enforce a rule, put the rule into types,
   storage or the responsible service.
4. **Separate looking from building.** Public contracts, permission boundaries, incompatible
   migrations and held designs need a clear decision first. Give the person who decides the smallest
   real choice, its price and your recommendation.
5. **Write the checks from the user's view,** including a failure or refusal where it fits. A design is
   not permission to release.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

The chosen or proposed design, the rejected options with reasons, the decisions still needed, the
smallest useful first part, and how it will be proven.
