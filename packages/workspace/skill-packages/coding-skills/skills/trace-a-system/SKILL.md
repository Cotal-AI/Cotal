---
name: trace-a-system
description: "Follow one real request through a system to see what happens, who owns the state and where it goes wrong. Use when the cause or the responsible part is unclear."
---

# Trace a system

**Use this when** it is unclear what happens, who owns the state or which part fails. Do it before you
propose a fix.

## Steps

1. **Write down where the user starts,** the version of the code, the version that is really running, the
   versions of all parts involved, and the user's role. A package on the disk does not prove what is
   running. If you only read code, say so.
2. **Follow one request from part to part.** At each step, name who acts, the input, who owns the state,
   what changes, the output and the number that identifies the request. Keep separate attempts apart.
   Look for places where a status becomes unknown, where ownership changes, and where repeating a step
   could do something twice.
3. **Make the smallest permitted observation that can decide between two explanations.** Check quoted
   lines in the exact version. Prefer invented test data, and do not read private content to learn how
   something is routed.
4. **Mark each finding:** observed, seen in the code, concluded, or unknown. If the trace ends too early,
   name the evidence you need. Do not guess.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

A short path with links to code or traces, the first place where it differs from what was expected, and
the next check that would decide. No fix, and no statement about a release.
