---
"@cotal-ai/connector-codex": patch
---

Let personal Codex conversations retry connecting after the local queue helper fails to initialize. The first failure is still reported, and the next call starts a fresh helper.
