---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

A terminal session's ledger row has a second key under the instance that serves it, `session.<instanceId>.<sessionId>`. The exchange, the callout and the session-connection sweep read that key first where they know the serving instance, and read the older `session.<sessionId>` only where the scoped key has never been written. A deleted scoped row ends the session instead of sending the read to the older key, and a row stored under a scoped key must name that key's instance. The `session-caller` claim gains an optional `instanceId`. Nothing writes the new key yet, so no session is accepted or refused differently after this change.
