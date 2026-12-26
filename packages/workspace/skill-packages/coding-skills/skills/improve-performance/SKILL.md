---
name: improve-performance
description: "Make something faster or cheaper with comparable measurements and a proven bottleneck. Use when slowness, overload or waste is measured."
---

# Improve performance

**Use this when** something is measurably slow, overloaded or wasteful.

## Steps

1. **Name what the user notices,** the workload, the versions, the number of measurements and the
   environment. Measure waiting time and running time separately. Say whether the start was cold or
   warm, and look at the slow cases, not only the average.
2. **Find the expensive step** and rule out other causes. A success after a long pause is still a
   problem. Two things that happen at the same time do not prove that one causes the other. Count
   finished work, not attempts or open connections.
3. **Change one limiting thing at a time.** Keep access checks, correctness, cleanup and continuity.
   Never become faster by throwing away valid work or by calling an unknown result a success.
4. **Measure the same workload before and after.** Report the spread, failures, resources and limits.
   Prefer the cheapest check that can decide. Do not repeat an unchanged experiment without a reason.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

Comparable numbers before and after, the cause, the price of the change, proof that results are still
correct, and the resource that now limits.
