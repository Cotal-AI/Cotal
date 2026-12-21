---
name: cstack-fix-bug
description: "Fix a Cotal defect by reproducing it on the user’s actual surface, tracing its cause and proving the same behavior after the change."
---

# Fix bug

**Use by:** Builder, when a defect or regression is reported.

## Workflow

1. State expected and observed behavior, scope, versions and permissions. Reproduce on the matching surface against the unchanged base. State the expected failing result first; distinguish not reproduced, wrong surface and not reached from a pass. Without a matching repro, stop before implementing a bug fix; continue diagnosis or label authorized containment separately. Use an unchanged historical baseline or isolated fixture, not mutation or fix reversion as proof.
2. Use a trace and prior decisions to isolate the first incorrect transition. Separate independent incidents and valid refusals. If the current architecture repeatedly creates the same bad state, fix that boundary or propose the design change rather than add concealment.
3. Implement the smallest change that fixes the mechanism. The normative SPEC governs wire behavior; get explicit authority for contract, permission, destructive or release changes. Keep containment separate and do not loosen access, replace a native user turn with a side note, or turn an uncertain result into success.
4. Rerun the same repro after the fix. Add focused coverage when it would catch recurrence; respect explicit test and release holds. Don’t rerun unrelated suites merely to increase counts, and don’t replay original user content.
5. Check the actual behavior on the candidate, not just a passing check or the presence of recovery UI. If the cause or the fix is still unproven, leave it open.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Before/after evidence, causal explanation, exact candidate revision, regressions checked, and what remains unverified.
