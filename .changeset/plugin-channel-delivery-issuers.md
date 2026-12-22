---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/manager": minor
"@cotal-ai/cli": minor
---

A delivery credential is now issued in the shape the space's plugin channel record asks for, so on a switched-on space it carries the plugin channel stream rows. `cotal up`, the Manager's renewal and an online `cotal doctor auth --fix` read the record before they mint, and a record that cannot be read stops the mint and keeps the current credential. An offline `doctor auth --fix` and `cotal deliver --dev-mint` read no record.

Breaking: `remintDaemonCreds(root, space, store, record, opts?)` takes a required `record` argument, either `{ servers, tls }` or `{ recordUnread: true }`. Any other value renews nothing.

The read uses a new `delivery-mode-reader` profile that lives at most 60 seconds and is never stored. For at most 60 seconds this credential can read any key of the space's records bucket.
