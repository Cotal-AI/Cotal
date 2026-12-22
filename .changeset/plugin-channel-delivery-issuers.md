---
"@cotal-ai/workspace": minor
"@cotal-ai/manager": minor
"@cotal-ai/cli": minor
---

A delivery credential's plugin channel stream rows now follow the space's plugin channel record, read immediately before the mint. No shipped path switches plugin channels on. A change that adds one must first fence credential issuance and renewal, including a mint already in progress, and must make every other change of that record, a restore included, take the same fence or be refused. `cotal up`, the Manager's renewal and an online `cotal doctor auth --fix` read the record before they mint, and a record that cannot be read stops the mint and keeps the current credential. An offline `doctor auth --fix` and `cotal deliver --dev-mint` read no record.

Breaking: `remintDaemonCreds(root, space, store, record, opts?)` takes a required `record` argument, either `{ servers, tls }` or `{ recordUnread: true }`. Any other value renews nothing.

The read uses a copy of the delivery credential, without the plugin channel rows, that lives at most 60 seconds and is never stored.
