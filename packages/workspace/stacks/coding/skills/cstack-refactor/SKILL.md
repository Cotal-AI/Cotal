---
name: cstack-refactor
description: "Simplify Cotal code or retire a redundant internal path while preserving existing behavior, state, permissions and supported callers."
---

# Refactor

**Use by:** Builder or maintainer, for a behavior-preserving structural change.

## Workflow

1. Name the behavior that must stay identical and measure the code or ownership ambiguity being removed. Trace relevant callers before changing types or moving state.
2. Establish a baseline that observes user-visible behavior rather than private implementation. Keep behavior changes, compatibility changes and necessary design decisions separate from the refactor.
3. Remove competing state and dead paths before adding abstraction. Check that code removal does not erase existing offline, permission or mixed-version behavior. Do not keep a second path just to make the diff look safe.
4. Rerun the same observable checks on the candidate and check callsites, generated contracts and cleanup as needed. When a caller cannot migrate in the same wave, record the reason and deletion condition instead of leaving a permanent silent fallback.

## After finishing, clean up

Finished, failed or cancelled: save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, clean up anything else no longer needed, and check nothing is left behind. Make sure your direct reports cleaned up, as each lead does for its own; once a report has stopped and saved its work, remove any disposable leftovers it missed. Leave shared files and live work alone.

## Return

What was removed or simplified, unchanged invariants, moved callers, exact evidence and any deliberate remaining compatibility path.
