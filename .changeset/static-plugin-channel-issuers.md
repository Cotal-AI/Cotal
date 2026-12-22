---
"@cotal-ai/cli": minor
"@cotal-ai/workspace": minor
---

Provisioned CLI agent credentials now follow the space's protected plugin channel mode when the broker issues them. Spawn, join and caller provisioning stop before minting when that state cannot be read. A file-only mint does not know whether a space has plugin channels on, so it issues as before and is not a supported way to issue for a space with plugin channels on.
