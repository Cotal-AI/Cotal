---
name: cstack-unblock-work
description: "Handle a stalled Cotal coding lane by identifying the real blocker and deciding what can proceed, be rerouted, or needs escalation."
---

# Unblock work

**Use by:** Responsible orchestrator, when a checkpoint is missed or readiness changes.

## Workflow

1. Check the task, dependency, current run/checkpoint, exact last result and who can act. Distinguish stale status from stalled work, permission denial from provider outage, and no useful independent work from unused capacity.
2. Act on what the evidence shows, within existing authority:
   - **Confirmed refusal:** the action definitely did not run. Fix the missing prerequisite, or authorize a reroute of work that has not started, within its existing scope. A reroute adds no access and does not get around a denied permission.
   - **Unknown outcome:** a missing row, receipt or pickup, timeout, lost lease or silent worker does not prove that nothing happened. Reconcile the original durable request/run, step, placement and effect receipt before any retry. Retry only on definitive nonexecution or documented server-side idempotent replay of the same key and payload; otherwise hold and record the outcome as unknown, and fence a second writer.
   - **Actual hold:** read its current source and scope. If it covers this action, or this action depends on what it holds, stop only this action and go to its holder. A hold on another action does not stop this one, even in the same lane.
3. Don’t manufacture a ready state, duplicate an uncertain effect, bypass grants or silently treat an intentional hold as optional. Production gates and genuine product/spec, access, spend or destructive decisions are holds: each stops the action it covers and whatever depends on it. Meanwhile, reuse evidence, run other ready lanes, or transfer to the right owner at a safe checkpoint. For infrastructure, name the constrained resource and measurements rather than sending a vague warning.
4. Only the responsible orchestrator escalates: one concise note with exact need, owner, recommendation and what can continue. Update on material change or resolution, not routine polls.

### On a due checkpoint

Open the owned lane's Linear or Cotalang record. Fetch the original run by its saved ID and compare its latest step, timestamp and receipt against the expected checkpoint. If it progressed, record what changed. If it is waiting on an identified dependency, record who can clear it and when to check again. If its state is not definitive, treat it as an unknown outcome.

Write evidence, state, next action and next due time back to that record. Continue independent work. If another owner must act, send one specific request. Return to Orchestrate Coding to cover the earliest remaining checkpoint with the same wake or rearm it, then read the wake back: it must be active and fire in time; an expired or disabled one covers nothing. Cancel if nothing remains.

## After finishing, clean up

Finished, failed or cancelled: save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, clean up anything else no longer needed, and check nothing is left behind. Make sure your direct reports cleaned up, as each lead does for its own; once a report has stopped and saved its work, remove any disposable leftovers it missed. Leave shared files and live work alone.

## Return

Resolved or parked/rerouted lane with reason and next checkpoint, or a single actionable escalation.
