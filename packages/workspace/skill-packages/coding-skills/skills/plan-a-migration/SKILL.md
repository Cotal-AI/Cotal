---
name: plan-a-migration
description: "Plan an upgrade or migration in which old and new versions, stored data, running work or a way back matter. Use before you move shared state or services."
---

# Plan a migration

**Use this when** shared state, a service or running work has to move to something new. This skill plans.
It does not permit the change.

## Steps

1. **List what is really there:** running versions, installed versions, old readers and writers, stored
   state, waiting work, holds and people who opted out. Do not export real identities or open private
   storage for this. Name what cannot be restored from the starting version.
2. **Plan stages that can be undone:** prepare the state, prove that old and new work together, hand
   over ownership, switch on, and remove the old way only after proof. Plan the way back so that
   undoing the change leaves all other access as it was. Use the existing release process.
3. **Try it with a test account and invented data** that match the starting version. Prove that the same
   work continues, that waiting work arrives exactly once, and that a new request gets an answer. After
   switching on, check which versions really run. Do not read real user data for this.
4. **Try the stop and the way back too.** If you cannot prove that work continues, leave running and
   waiting work alone and name the problem. This plan alone is no reason to stop something that runs,
   delete state or move further computers.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

The stages in order, the decisions and permissions each one needs, what must be true before the next
one, the way back, and a form for the comparison before and after.
