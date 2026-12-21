---
name: cstack-plan-migration
description: "Plan a compatible Cotal upgrade or migration involving old and new readers, live agents, stored state, or rollback."
---

# Plan migration

**Use by:** Maintainer or release lead, before migrating shared state, services or running agents.

## Workflow

1. Inventory versions actually running, installed versions, old readers/writers, necessary state boundaries, queued work, holds and opt-outs without exporting live identities or accessing private stores. Name what cannot be recovered from the starting version.
2. Plan reversible stages: prepare state; prove old/new compatibility; transfer ownership; activate; then retire old paths only after evidence. Support explicit rollback without changing unrelated access or space membership. Use the existing release process.
3. Use an authorized disposable native session and synthetic marker. Match the starting version and connector; prove the same original chat, exactly one queued delivery and a fresh answered turn. Keep identifiers local and report only approved comparisons and counts. No live session database, transcript, environment or credential reads. Verify actual daemon, Manager and connector versions after activation. If no reconnect is claimed, also compare the transport identity.
4. Test abort and rollback boundaries. If exact continuation cannot be proven, leave live agents and queued work intact and state the blocker. Do not stop a running agent, clear state or roll out to other machines on the strength of this plan alone.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Sequenced migration, permission/rollback calls, per-stage gates and a before/after continuity receipt template.
