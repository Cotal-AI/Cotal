---
name: build-a-feature
description: "Build an agreed feature from the outcome a user should see, with checks named in advance and without adding scope or access. Use when what to build is already decided."
---

# Build a feature

**Use this when** the outcome and scope are agreed. If an interface, stored data or ownership is still
open, settle the design first.

## Steps

1. **Read the task and the decisions.** Turn the goal into results that someone can observe, and name
   what is not included. Check what already exists before you add another service, process or view.
2. **Give new state one owner.** Define the data and its limits before you build the interface. Leave
   decisions about tools and permissions with the service that owns them. Do not mix in unrelated
   changes to features, credentials or publishing.
3. **Build a thin, complete slice** through the entry point that people really use. Keep the behavior
   around it. Show the truth when something is unsupported, refused or unknown. Separate what already
   works alone from what still depends on another part.
4. **Run the agreed check on the exact version.** If the real service is not available, name the
   stand-in and what is therefore not proven. A saved switch, a mock or a merged change does not show
   that the feature works.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

A small change and its evidence: the scope, the user action that now works, a refused or invalid case
where it matters, and what is still missing.
