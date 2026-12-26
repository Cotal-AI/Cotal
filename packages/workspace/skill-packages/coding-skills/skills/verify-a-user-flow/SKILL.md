---
name: verify-a-user-flow
description: "Check a feature the way a user reaches it, instead of trusting a mock, a green test, a screenshot or the code. Use before you say that something works."
---

# Verify a user flow

**Use this when** you want to say that something works for users, before or after a release.

## Steps

1. **Choose the same place, role, versions and permissions that the user has.** Use test accounts, test
   areas and invented data that you may use. Do not read real user data, login data or private
   conversations. Write down what is a stand-in, what is the real service and what is live.
2. **Do what the user does,** step by step. Check the result on both sides: what the user sees, and what
   arrived at the other end. For a connection to another service, really use it. Saving the setting
   does not show that it works.
3. **Add a case that is refused, invalid or interrupted,** if it could change your answer. Never replace
   a step of the user with a call that needs more rights than the user has.
4. **Read the last check itself.** Did it run, how many things did it compare, and how did it end? A
   finished script or a loaded page is not enough. Report each case as passed, failed, not reached or
   not run, with the reason.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

Where you started, the role, the versions, what you did and what happened, and a statement that goes no
further than that. Use an earlier result again only for the same version, role, place and statement.
