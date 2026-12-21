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
4. Verify the old writer stopped and the receiver checked the checkpoint before acting. Do not replay a step whose outcome is unknown: reconcile the original run through Unblock Work first, and keep a second writer out. Clean only inactive authorized scratch that is known disposable, after preserving proof and unpushed work.

### Transfer checkpoint coverage

The outgoing owner links the durable record and identifies the existing run, latest evidence, next observable checkpoint, and due time with timezone. The incoming owner opens that record, confirms ownership and current run state, then adds the lane to their own earliest-due wake calculation. Record the new owner and wake coverage in the same record. Once the receiver confirms coverage, the outgoing owner removes the lane from their own wake calculation. Do not assume a reminder in chat follows the lane.

## After finishing, clean up

Finished, failed or cancelled: save your results and unpushed work, then remove your own temporary files, worktrees and processes, and any left by direct reports that have stopped and saved theirs. Leave shared files and live work alone.

## Return

Handoff with four fields: what changed, what proves it, next action, and blocker. Include ownership transfer time and identifiers needed to resume.
