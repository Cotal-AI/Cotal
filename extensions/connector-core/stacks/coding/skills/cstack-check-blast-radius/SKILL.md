---
name: cstack-check-blast-radius
description: "Map what an existing Cotal change could break across callers, runtimes, versions and authorization boundaries before the change lands."
---

# Check blast radius

**Use by:** Builder or reviewer, when an apparently small diff touches shared behavior.

## Workflow

1. Start at the changed state, command, schema or route. Follow real callers and readers, including Cloud, desktop, CLI and relevant connectors. Record concrete dependency links rather than listing every possible surface.
2. Identify the expected unaffected behavior, capabilities that are not present, and the riskiest mixed-version combination. Check launch, reconnect, queued turns, access revocation and cleanup only where the change can affect them.
3. Compare read paths with write paths. A control whose label sounds read-only must not trigger an unrelated mutation. For authorization claims, verify at the authoritative service, not only the interface.
4. Pick the smallest tests that could change the landing or rollout decision. Reuse a valid exact-input receipt; label source-only or unexercised paths rather than making blanket claims.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Affected callers, held invariants, minimal decision-relevant verification and residual risks.
