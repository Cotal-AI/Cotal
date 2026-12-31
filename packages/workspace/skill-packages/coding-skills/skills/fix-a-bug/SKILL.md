---
name: fix-a-bug
description: "Fix a defect: reproduce it where the user sees it, find the cause, and prove the same behavior after the change. Use when something works differently than expected."
---

# Fix a bug

**Use this when** something worked differently than expected.

## Steps

1. **Say what was expected and what happened,** with scope, versions and permissions.
2. **Reproduce it** in the same place, with the unchanged version. Say in advance which failure you
   expect. "Not reproduced", "wrong place" and "did not get that far" are three different results, and
   none of them is a pass. Without a matching reproduction, do not build a fix. Continue looking, or
   call it a temporary protection if someone permitted one. For the comparison, use an unchanged older
   version or a separate test setup.
3. **Find the first wrong step.** Use a trace and earlier decisions. Keep separate problems apart, and
   recognize refusals that are correct. If the structure creates the same bad state again and again,
   repair that boundary or propose a design change. Do not hide the symptom.
4. **Set the boundary before the first change.** Look for the same fault in neighbouring places, and write
   down which of them belong to the task. Report the others with their place. They are their own work,
   unless your change makes them worse.
5. **Make the smallest change that repairs the cause.** If the project has a binding specification, it
   decides. Changes to a contract, permissions, data deletion or a release need a clear decision. Do
   not loosen access, and do not turn an uncertain result into a success.
6. **Run the same reproduction again.** Add a focused test if it would catch a repeat. Respect holds on
   tests and releases. Do not run unrelated tests to get a higher number, and do not send a user's
   original content again.
7. **Check the real behavior,** not only a green check or a new error message. If the cause or the fix
   is not proven, leave the bug open.
8. **Before you ask for a review,** run the checks the project requires, on exactly the version you hand
   over. If one fails or could not run, say so.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

The evidence before and after, the cause, the exact version, other places with the same fault, what else
was checked, and what is not proven.
