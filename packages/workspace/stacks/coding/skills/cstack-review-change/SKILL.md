---
name: cstack-review-change
description: "Independently review a Cotal diff and its acceptance evidence before sign-off; use for code review, not rollout authorization."
---

# Review change

**Use by:** Reviewer without ownership of the candidate implementation when feasible.

## Workflow

1. Read the explicit task, prior decisions and current holds before the diff. Pin the candidate commit and tree; follow changed callsites and dependencies. Recheck affected assertions and approval scope when the head, base or relevant environment changes.
2. Review the actual user-visible contract, wrong-state/failure paths, maintainability and scope. Match evidence to the changed invariant. Regenerate or rerun a targeted check when a claim could change the verdict; a wrapper success, misleading test name, build success or stale receipt is insufficient.
3. For each finding supply severity, file/line at the reviewed revision, material impact and reproducible or source-backed evidence. Avoid stylistic noise, unnecessary extra gates and repeated full suites; honor explicit security, contract and release gates.
4. Return pass, request changes, or no verdict by required lens. A skipped or unreached cell is no verdict. Keep test totals, what was actually run and reviewer coverage distinct.

## After finishing, clean up

Finished, failed or cancelled: save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, clean up anything else no longer needed, and check nothing is left behind. Make sure your direct reports cleaned up, as each lead does for its own; once a report has stopped and saved its work, remove any disposable leftovers it missed. Leave shared files and live work alone.

## Return

Reviewed commit/tree, findings and evidence, verdict per required lens, and exact remaining blockers or untested behavior.
