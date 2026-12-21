---
name: cstack-review-access
description: "Review Cotal authorization, isolation, revocation and disclosure when a change touches access or a protected operation."
---

# Review access

**Use by:** Access reviewer, with an independent negative-case check where practical.

## Workflow

1. Read the approved decision record. Map actor, target, space, parent authority, capability and the authoritative check for each relevant operation. A role, tag, discovery result, UI state or supervisor relationship does not grant power by itself.
2. Keep consent, discovery, actual use and ongoing authorization distinct. Verify a narrower grant really is narrower, that actors stay within their own authority and that status displays don't disclose hidden objects.
3. With authorized isolated identities, exercise an allowed actor, ungranted actor, lost grant or membership, wrong space and stale/replayed request when relevant. Verify server refusal and zero unauthorized effects; test already-open or queued delivery if revocation matters. Measure propagation before promising timing.
4. Unknown or stale is not allowed, signed out, or anything more specific without positive evidence. Return a safe reason without exposing secrets or private content. Do not widen real grants or weaken checks to get a green run.
5. Treat broader authority, access model redesign and public contract changes as decisions for the authorized owner, not implied by this review.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Actor/action matrix with expected and observed outcomes, authoritative enforcement point, revocation evidence, verdict and limits.
