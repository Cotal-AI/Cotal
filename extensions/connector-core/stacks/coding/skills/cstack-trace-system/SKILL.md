---
name: cstack-trace-system
description: "Trace the actual execution path for a Cotal coding task when behavior, state ownership, or the failing boundary is unclear."
---

# Trace system

**Use by:** Investigator or builder, before proposing a fix.

## Workflow

1. Pin the user entry point, repository revision, serving build, connector/harness versions and actor role. A package on disk is not proof of what is running. If tracing source only, say so.
2. Follow one request across component boundaries. At each hop name the actor, input, state owner, transition, output and correlation ID. Keep distinct attempts distinct. Look for where a status becomes unknown, where ownership moves, and where a retry could create a side effect.
3. Use the smallest authorized observation that distinguishes competing paths. Verify cited lines at the exact revision. Prefer synthetic IDs and redacted metadata; do not inspect private content to establish routine routing.
4. Mark each finding observed, source-confirmed, inferred or unknown. If the trace ends before the disputed stage, name the evidence needed rather than guessing.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

A short path map with source/trace links, the first divergence, and the next discriminating check. No fix or release claim.
