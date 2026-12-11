---
"@cotal-ai/seat": minor
---

A seat launched with an assignment now serves only its claiming Manager, so a connection that never claimed it can no longer operate it or learn how its startup went. Such a seat refuses a protocol 1 `hello` at every generation, and reports its startup outcome only to the claimant: in the claim reply and as a `startup` event to the holder. A seat launched without an assignment keeps protocol 1 and keeps the outcome in its `hello` reply.
