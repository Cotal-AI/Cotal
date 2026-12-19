---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
"@cotal-ai/manager": patch
---

A Manager now writes each session's ledger row under its own serving instance, and its session-ledger credential may write only that instance's rows. The credential used to hold a one-token `session.*` grant, so any Manager in a space could overwrite any session's row, including a peer's. It is now pinned to `session.<instanceId>.*` for the instance it was minted for, and the profile refuses to mint without that pin. The session claim the exchange stamps carries the row's own serving instance rather than the caller's, so the callout re-checks the same row the exchange read. Rows written by an earlier release stay at the unscoped key and are still read there.
