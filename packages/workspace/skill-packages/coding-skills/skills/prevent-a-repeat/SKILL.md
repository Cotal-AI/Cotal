---
name: prevent-a-repeat
description: "Turn a mistake that has happened at least twice into a lasting protection in design, types, checks or tests. Use after two cases with the same cause, not after every fix."
---

# Prevent a repeat

**Use this when** the same cause has led to two separate mistakes or corrections. Not after every fix.

## Steps

1. **Find two concrete cases and show the shared cause.** The same symptom can have different causes.
   Check which decisions and protections already exist, so that you don't create a second rule or a
   duplicate test.
2. **Choose the strongest protection that is practical,** in this order: remove the wrong way or give the
   state one owner. Make the wrong state impossible to express. Add a check at the responsible service
   or in the automatic checks. Add a focused test. Use a text or a skill only for judgment that no
   program can make.
3. **Show that the protection works.** An unchanged older version or a separate test setup must fail it,
   and the intended behavior must pass. Leave binding specifications and holds as they are.
4. **Name the owner and the exact rule** that is now protected. If the design or an outside contract
   needs a decision, bring a small proposal instead of another warning.
5. **Remove old instructions** only after you have shown which protection replaces them.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

Both cases with sources, the shared cause, where the protection sits, proof that it catches the mistake
or a clear gap, and the owner.
