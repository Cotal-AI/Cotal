---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
"@cotal-ai/manager": patch
---

A Manager now writes each session's ledger row under its own serving instance, and its session-ledger credential may no longer write another Manager's row. The credential held a one-token `session.*` grant, so any Manager in a space could overwrite any session's row, a peer's included. It is now also pinned to `session.<instanceId>.*` for the instance it was minted for, and the profile refuses to mint without that pin. The pin comes from the registration's own instance rather than from any new request field, and the one-token grant stays beside it while the unscoped key is still in use, so a Manager of an earlier release keeps working against an updated auth service. The session claim the exchange stamps carries the row's own serving instance rather than the caller's, so the callout re-checks the same row the exchange read.
