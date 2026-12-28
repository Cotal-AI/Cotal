---
name: close-a-lane
description: "Finish a lane with the exact version, its proof, an accepted outside check and a clean end. Use when the work of your lane seems finished or the lane is cancelled."
---

# Close a lane

**Use this when** the work of your lane seems finished, or when the lane is cancelled. Only the lead closes
a lane.

## Steps

1. **Check the result yourself.** It exists, it is the final version, and the proof belongs to this
   version. A finished run or a green step is not enough.
2. **Check the outside review.** It names the same version and accepts it, or every problem was settled as
   described in "Settle an outside review". Tell the orchestrator as soon as the version is accepted.
3. **Write into the record:** the result and where it is, the version, the proof, the check, and the open
   points with an owner for each.
4. **Clean up.** Ask the workers to save their results and remove what they created only for this lane:
   temporary files, copies, worktrees and processes. Check it. If a worker has already ended, remove the
   leftovers yourself, but only things that clearly belong to this lane.
5. **Stop workers that are no longer needed,** after their results are safe.
6. **Remove your reminder,** tell the orchestrator, and leave the lane's channel. The workers leave it too.

**If the lane is cancelled,** do steps 3 to 6 and write down why it ended and what remains.

## Result

A closed record with result, version, proof and open points. Nothing of the lane is still running or
lying around.
