---
name: verify-a-release
description: "Check that a release was built from the approved version, really runs and does not interrupt work. Use before or after a version goes live. It gives no permission to release."
---

# Verify a release

**Use this when** a permitted release is about to go live, or just did. This skill checks. It does not
permit a release.

## Steps

1. **Keep five things apart:** the approved version, what was merged, the package, what was installed,
   and what is really running. Use the existing tools to connect the source with the exact package. A
   merged change is not released, and an installed package may not be running.
2. **Repeat only checks that affect the decision.** Reuse a result only for exactly the same input. Test
   the published package in the way users get it, if tests of the source cannot show that. Write down
   what was skipped or replaced, and why.
3. **If running work must continue,** try it with a test account and invented data. Prove that the same
   work continues, that waiting work arrives exactly once, and that a new request gets an answer. Do not
   read real user data for this.
4. **Respect limits:** security, integrity, holds, the permission to release and the conditions for going
   back. Advice from a review is not a new hurdle by itself. If a check fails or a required way is not
   proven, say exactly that. Do not stop a service, restart running work or move data to make a check
   pass.
5. **Read the holds again right before the step that makes the version live.** Someone may have set one
   since your first check. If there is one, that step waits, and you tell whoever does the release. If a
   hold came too late, say so, with both times, and name the agreed way to go back.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

The exact source and package, the versions that run, what users can do, whether work continued, the
limits, and a recommendation to go back if there is a reason.
