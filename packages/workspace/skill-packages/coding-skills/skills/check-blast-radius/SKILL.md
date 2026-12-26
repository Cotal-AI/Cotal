---
name: check-blast-radius
description: "Find out what a change could break in callers, running versions and access rules before it is merged. Use when a small change touches something that many parts share."
---

# Check the blast radius

**Use this when** a change looks small but touches something shared: state, a command, a data format or
an address.

## Steps

1. **Start at what changes, and follow the real callers and readers** in every part of the product.
   Write down actual dependencies, not every place that could exist.
2. **Name what must stay the same,** what does not exist at all, and the riskiest mix of old and new
   versions. Check start, reconnect, waiting work, withdrawn access and cleanup only where the change
   can affect them.
3. **Compare reading with writing.** Something that sounds like "show" must not change anything. For
   statements about access, check the service that decides, not only the interface.
4. **Choose the smallest checks that could change the decision.** Reuse an earlier result only if it
   covers exactly the same input. Mark what you only read and what nobody tried, instead of making a
   general promise.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

The affected callers, what stays the same, the few checks that matter, and the remaining risks.
