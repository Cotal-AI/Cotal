---
name: cstack-unblock-work
description: "Handle a stalled Cotal coding lane by identifying the real blocker and deciding what can proceed, be rerouted, or needs escalation."
---

# Unblock work

**Use by:** Responsible orchestrator, when a checkpoint is missed or readiness changes.

## Workflow

1. Check the task, dependency, current run/checkpoint, exact last result and who can act. Distinguish stale status from stalled work, permission denial from provider outage, and no useful independent work from unused capacity.
2. Work around reversible blockers within existing authority: reuse evidence, run a different ready lane, or transfer to the right owner at a safe checkpoint. For infrastructure, name the constrained resource and measurements rather than sending a vague warning.
3. Don’t manufacture a ready state, duplicate an uncertain effect, bypass grants or silently treat an intentional hold as optional. A genuine product/spec, access, spend, or destructive decision should stop only that affected lane.
4. Only the responsible orchestrator escalates: one concise note with exact need, owner, recommendation and what can continue. Update on material change or resolution, not routine polls.

### On a due checkpoint

Open the owned lane's Linear or Cotalang record. Fetch the original run by its saved ID and compare its latest step, timestamp and receipt against the expected checkpoint. If it progressed, record what changed. If it is waiting on an identified dependency, record who can clear it and when to check again. If no definitive state is available, record it as unknown and reconcile the original run before considering a restart.

Write evidence, state, next action and next due time back to that record. Continue independent work. If another owner must act, send one specific request. Return to Orchestrate Coding to cover the earliest remaining checkpoint with the same wake or rearm it; cancel if nothing remains.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Resolved or parked/rerouted lane with reason and next checkpoint, or a single actionable escalation.
