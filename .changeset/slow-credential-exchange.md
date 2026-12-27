---
"@cotal-ai/auth": patch
"@cotal-ai/connector-core": patch
---

An agent's call to its Manager, as to stop itself or to yield its turn, no longer fails because signing in took long. The time to connect began before the credential was there and could run out while the credential was still on its way. Unless the caller names a deadline, that time now begins when the credential is there.

`cotal agent-bearer` now also asks a second time when nobody answered its first connection, and its error names the reason, such as `fetch failed: ETIMEDOUT`. When the message server doesn't answer in time, the call to the Manager says so.
