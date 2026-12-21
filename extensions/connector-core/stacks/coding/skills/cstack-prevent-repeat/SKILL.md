---
name: cstack-prevent-repeat
description: "Turn a repeated Cotal engineering mistake into a durable design, type, CI or test guard after finding evidence of the repeated class."
---

# Prevent repeat

**Use by:** Maintainer after two independent corrections or failures of the same mechanism, not as a routine add-on to each fix.

## Workflow

1. Find two concrete examples and show the shared mechanism. Separate repeated symptoms from the same underlying fault. Check existing decisions and controls so you do not create a competing process or duplicate test.
2. Prefer removing the invalid path or assigning one state owner. If that is impractical, make invalid states unrepresentable, add an authoritative boundary/CI check, or add a focused behavior test. Use skills or documentation for judgment that cannot be encoded.
3. Demonstrate that the existing behavior would fail the new control on a safe historical revision or isolated fixture, and that the intended behavior still passes. Use an unchanged historical baseline and the existing authorized test method, not mutation or fix-reversion proof. Preserve normative contracts and explicit holds.
4. Identify the owner and the exact invariant enforced. If architecture or external contract needs approval, return the decision and a small recommended design instead of masking the recurrence with another warning.
5. Retire redundant instructions only after showing which real enforcement now covers them.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Two source-backed examples, shared cause, enforcement point, red/green evidence or explicit gap, and owner.
