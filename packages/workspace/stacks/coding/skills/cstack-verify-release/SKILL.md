---
name: cstack-verify-release
description: "Verify that an authorized Cotal release is built correctly, serving the intended version, and not interrupting active work."
---

# Verify release

**Use by:** Release operator or independent verifier; this skill checks a release and grants no authority to deploy.

## Workflow

1. Separate approved head, landed tree, package/manifest, deployed revision and actual running components. Use existing release tooling to bind the source tree to the exact artifact and verify registry identity separately from rollout. Don’t call a merged PR shipped or an installed package active.
2. Rerun only checks that affect the decision. Reuse exact-input evidence; test the published artifact on the supported path when source tests cannot prove packaging or native plugin load. Record skipped or superseded work and why.
3. Where continuity matters, Use an authorized disposable native session and synthetic marker. Match the starting version and connector; prove the same original chat, exactly one queued delivery and a fresh answered turn. Keep identifiers local and report only approved comparisons and counts. No live session database, transcript, environment or credential reads. Use the same approved receipt if the inputs and claim match; no reconnect also requires unchanged transport identity.
4. Honor security, integrity, named holds, production authorization and rollback criteria. Advisory review or CI is not a new shipping gate. If a gate fails or a required route is unproven, say exactly that. Don’t stop a service, restart live agents or silently migrate state to make a check pass.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Release receipt: exact tree/artifact, serving versions, user-flow results, continuity observations, limitations and any rollback recommendation.
