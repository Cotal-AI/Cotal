---
name: review-a-change
description: "Review someone else's code change and its evidence before it is accepted. Use for code review. It does not decide about a release."
---

# Review a change

**Use this when** a change needs a judgment before it is accepted. Best done by someone who did not
write it.

## Steps

1. **Read the task, the earlier decisions and current holds before the code.** Note the exact version.
   Follow the changed callers and dependencies. If the version, its base or the environment changes,
   check the affected statements again.
2. **Judge what the user gets,** wrong and failed states, how easy the code is to maintain, and whether
   the scope is right. Match each piece of evidence to what changed. Run a check yourself if its result
   could change your judgment. A finished script, a test with a promising name, a successful build or
   an old result is not enough.
3. **For each problem, name** how serious it is, file and line in this version, what can happen, and how
   to see it. Leave out matters of taste, extra hurdles and repeated full test runs. Respect required
   checks for security, contracts and releases.
4. **End with one of three results** for each area you had to check: accepted, changes needed, or no
   judgment. A check that was skipped or not reached is "no judgment". Keep apart how many tests exist,
   what really ran and what you looked at.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

The version, the problems with evidence, the result for each area, and what is still blocked or
untested.
