---
"@cotal-ai/cli": patch
---

`cotal up` and `cotal up --restore` no longer refuse because another Cotal installation's update was interrupted. When two installations share a Cotal home and the interrupted update record and snapshot prove the other installation owns it, `up` starts the stack if this installation's connectors are already reconciled, as a local `cotal spawn --detach` already could. An update of this installation, a live updater, a record whose journal or snapshot is missing or disagrees, connectors that would need a reconcile, a user-auth stack, `cotal up -f` and `cotal backup restore` still refuse with "an interrupted update needs restoration".
