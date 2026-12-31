---
name: cstack-orchestrate-coding
description: "Coordinate multiple dependent or parallel coding steps in Cotalang with named ownership, bounded proof work and actionable escalation. Not for simple handoffs."
---

# Orchestrate coding

**Use by:** Coding swarm lead, when work has more than a simple handoff.

## Workflow

1. Read the Linear task, current decision comments, dependencies, explicit holds and existing assignments. Preserve one authoritative issue and one writer per conflicting surface. Split only lanes that can genuinely move independently.
2. Use Cotalang for multi-step work. Specify an already-authorized placement and verify the actual Manager, harness/model and worktree. Choose cheaper adequate models for routine work; reserve stronger models for difficult design, diagnosis or review. Reconcile the original durable request/run, step, placement and effect receipt. A missing row, timeout, lost lease or silent worker is not proof of no effect. Retry only on definitive nonexecution or documented server-side idempotent replay of the same key and payload; otherwise hold the outcome as unknown and fence a second writer.
3. Give each lane its scope, actual entry point, stop condition, how to run the proof and expected receipt. Reuse the existing test queue; admit work by measured headroom, not calendar slots, and avoid duplicate or obsolete revisions. Reserve capacity as a ceiling, not as an obligation to fill idle seats.
4. Count a lane as picked up only on evidence from the intended worker: its receipt, or its first expected step in the run. A sent assignment or accepted turn is not pickup. Take the typed result and evidence back to Linear, and close the lane only with a terminal workflow outcome and the exact artifact or verdict, including the revision it covers; green steps alone are not completion. Preserve live work at a safe checkpoint; retire disposable workers only after ownership and evidence are secure.
5. Workers report to their own lead. Resolve routine blockers within authority, and escalate only a decision, permission, capacity or ownership constraint that genuinely needs another owner.

### Delegate a whole feature when it needs a lead

- **Choose the depth.** For one bounded outcome, assign a worker directly. For a feature with multiple independent lanes and integration work, assign one sub-orchestrator the whole feature. A sub-orchestrator can do the same for a large subfeature. Add another level only if it can own and verify a distinct outcome; don't create leads that only forward messages.
- **Give the child a concrete brief.** Link the parent issue and record the child's owner, scope and exclusions, dependencies, authorized tools and placements, capacity budget, acceptance evidence and next checkpoint. The child reads this skill before splitting work, claims one owner per lane, and uses Cotalang for ready independent lanes. A delegation does not grant new access or capacity. Keep one writer per conflicting surface.
- **Check one level down.** Each lead monitors only its direct assignments in their durable records. The feature lead rolls up outcome, proof, next checkpoint and any blocker that needs the parent. The parent coordinates shared dependencies, resolves conflicts and accepts the integrated result; it does not poll or duplicate the feature lead's worker checks. On a missed checkpoint, ask the assigned lead or transfer ownership through Handoff or Resume; first reconcile existing runs.
- **Example:** The platform lead delegates a plugin migration to a feature lead. The feature lead assigns the connector change and compatibility checks in parallel. If compatibility spans several harnesses and needs independent coordination, it gets its own lead. The platform lead follows the feature receipt, not every harness run.

### Monitor your owned lanes

**Start here at dispatch, resume, or a timer wake.** Open the existing Linear issue or durable Cotalang record for each active lane you directly own, including feature assignments to child leads. Fetch the owner, run/request ID, last evidence, next observable checkpoint and due time (with timezone). If any field is missing for your lane, fill it in there; do not start a second tracker. Track other teams' dependencies in your own lane record and follow up with their owners, but do not take over their monitoring.

1. **Before ending the dispatch turn:** Save the first checkpoint and due time. If pickup is not proven yet, make it the first checkpoint and let the wake check it; you can end the turn. Find the earliest due checkpoint across your owned lanes. In Claude Code, use the built-in scheduled-task tool to set a one-shot for that time, or reuse an existing wake that will cover it. Put a durable record link in the prompt: “Open [record]. Check all my due coding lanes using their recorded run IDs. Write back what moved, what is blocked, and the next due time. Rearm for the earliest remaining checkpoint.” In any harness, read the wake back: it must be active and next fire in time for that checkpoint. An expired or disabled wake covers nothing. Save its ID and time in the record. Do not schedule one timer per lane.
2. **When the timer fires or a real run event arrives:** Reopen the durable records. For a timer, take only due owned lanes; for a run event, also reconcile the affected owned lane. Fetch each original run's latest step, status and outcome/side-effect receipt. Compare them to the last recorded checkpoint. Use Unblock Work for missed or uncertain checkpoints. Never relaunch just because a receipt is missing.
3. **Before ending the check:** Write back evidence and timestamp, current state, next action, and the next checkpoint and due time (or close the lane with terminal evidence). Recalculate the earliest remaining deadline, keep one wake that covers it and read it back the same way; cancel monitoring when you own no active lanes.

In another harness, use its wake feature or an existing durable team reminder, and read it back the same way. If neither can be confirmed to cover the checkpoint, record the gap and hand it to a named owner who can. Don't stop real work to run a timer demo. No new scheduler dependency.

## After finishing, clean up

Finished, failed or cancelled: save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, clean up anything else no longer needed, and check nothing is left behind. Make sure your direct reports cleaned up, as each lead does for its own; once a report has stopped and saved its work, remove any disposable leftovers it missed. Leave shared files and live work alone.

## Return

Named lane owners, workflow/run IDs, checkpoint and result evidence, and one deduplicated escalation only when necessary.
