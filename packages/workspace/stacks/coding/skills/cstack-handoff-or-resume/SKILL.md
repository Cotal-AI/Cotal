---
name: cstack-handoff-or-resume
description: "Transfer in-flight Cotal coding work or recover it from a checkpoint without losing edits, replacing an original chat, or repeating a side effect."
---

# Handoff or resume

**Use by:** Outgoing or incoming worker and their orchestrator, at a safe pause or change of ownership.

## Workflow

1. Find the source of truth for the task and verify the current owner. Check whether the prior turn or external side effect is still running or uncertain. A silent worker may still be writing; do not claim ownership twice.
2. Capture task scope and latest decision, run/step, branch, commit/tree, outstanding uncommitted work, proof links, pending or completed side effects and next action. Keep private chat contents out; use bounded references and the minimum necessary evidence.
3. Resume the exact native conversation if the user-facing work depends on it. For replaceable disposable coding workers, start a successor only after the previous lane has stopped writing and its results are secured. Never count a fresh conversation as continuation.
4. Verify the old writer stopped and the receiver checked the checkpoint before acting. Reconcile the original durable request/run, step, placement and effect receipt. A missing row, timeout, lost lease or silent worker is not proof of no effect. Retry only on definitive nonexecution or documented server-side idempotent replay of the same key and payload; otherwise hold the outcome as unknown and fence a second writer. Clean only inactive authorized scratch that is known disposable, after preserving proof and unpushed work.

### Transfer checkpoint coverage

The outgoing owner links the durable record and identifies the existing run, latest evidence, next observable checkpoint, and due time with timezone. The incoming owner opens that record, confirms ownership and current run state, then adds the lane to their own earliest-due wake calculation. Record the new owner and wake coverage in the same record. Once the receiver confirms coverage, the outgoing owner removes the lane from their own wake calculation. Do not assume a reminder in chat follows the lane.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Handoff with four fields: what changed, what proves it, next action, and blocker. Include ownership transfer time and identifiers needed to resume.
