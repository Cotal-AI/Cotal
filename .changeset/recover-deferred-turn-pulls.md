---
"@cotal-ai/connector-core": patch
---

Recover a pending workflow turn on reconnect when the previous pull reply was lost and its retry fell while the seat was offline. Idle seats with no pending pull still do not poll.
