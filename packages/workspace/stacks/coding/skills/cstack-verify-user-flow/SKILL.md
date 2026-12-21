---
name: cstack-verify-user-flow
description: "Verify a Cotal feature through the actual user-facing entry point rather than a mock, green fixture, screenshot or code read."
---

# Verify user flow

**Use by:** Verifier on a candidate or a deployed build, before asserting user-visible behavior works.

## Workflow

1. Select the matching surface, signed-in role, harness, versions and existing authorization. Use authorized disposable accounts, spaces and synthetic data for continuity and negative tests. Use only approved fields; keep identifiers local. No live session DB, transcript, environment or credential reads. Record what is a fixture, stand-in, actual provider or live production read.
2. Drive the same actions the user performs. Verify the resulting behavior on both sides of the boundary: for a Session turn, check the synthetic marker in the disposable native chat and correlate its receipt; for an integration, actually use the configured capability rather than just save the toggle.
3. Include a representative refusal, invalid or reload/reconnect case if it could change the conclusion. Preserve account boundaries; never substitute privileged API calls for actions the ordinary user should be able to perform.
4. Check the final assertion, nonzero assertion count and inner exit, not only a wrapper success or public asset load. Report each case as passed, failed, not reached or not run, with exact reason.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Entry point, actor, revision and versions, before/after or action/outcome evidence, and a bounded claim. Reuse a receipt only for the same build, role, harness, surface and claim; count duplicate effects. No reconnect requires checking both native session and transport identity.
