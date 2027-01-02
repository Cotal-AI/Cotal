---
name: refactor
description: "Simplify code or remove an unneeded internal path while behavior, stored state, permissions and supported callers stay the same. Use when only the structure of the code should change. Not needed for a single rename or another one-line edit."
---

# Refactor

**Use this when** the structure should change and the behavior should not.

## Steps

1. **Name what must stay the same,** and what you will remove: duplicate code, unclear ownership.
   Measure it if you can. Follow the callers before you change types or move state.
2. **Record the behavior first** in a way that shows what users see, not how the inside works. Keep new
   behavior, compatibility changes and design decisions out of this change.
3. **Remove competing state and dead paths before you add an abstraction.** Check that you don't lose
   behavior for offline use, permissions or mixed versions. Do not keep a second path only to make the
   change look safer.
4. **Run the same checks again,** and look at callers, generated files and cleanup. If a caller cannot
   move now, write down why, and when the old path may go. Do not leave a silent second way forever.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

What was removed or simplified, what stayed the same, which callers moved, the evidence, and any old
path that was kept on purpose.
