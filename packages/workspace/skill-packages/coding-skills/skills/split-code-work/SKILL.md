---
name: split-code-work
description: "Split a code change into parts that several people or agents can work on at the same time without disturbing each other. Use before more than one writer works in the same code base."
---

# Split code work

**Use this when** several people or agents will change the same code base. For one bounded change, one
writer is faster.

## Steps

1. **Look for parts that can really move alone.** Two parts that change the same files, data format or
   generated output are one part, or have a fixed order. Decide shared interfaces first.
2. **Give each part one writer,** and its own branch and worktree from a named starting version. Nobody
   switches the branch of a folder that others use.
3. **For each part, write down** the goal, the entry point, what is not included, how to check it, and
   when to stop.
4. **Share test machines on purpose.** Use the existing queue. Start as much as the measured free capacity
   allows. Free capacity is a limit, not a duty to fill it. Do not test the same version twice, and
   don't test a version that has been replaced.
5. **Bring the parts together in small steps.** Check again after joining, because two correct parts can
   be wrong together. An earlier result counts only for the version it was made with.

If a part turns out to depend on another, stop, say so and change the split. Don't work around it.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

The parts with writer, branch, starting version and check, the order where one exists, and the state of
the joined version.
