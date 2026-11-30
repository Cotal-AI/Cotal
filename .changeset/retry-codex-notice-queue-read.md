---
"@cotal-ai/connector-codex": patch
---

Retry a Codex internal error once when reading the queue before submitting a conversation notice. A queue write with an unconfirmed result is not replayed.
