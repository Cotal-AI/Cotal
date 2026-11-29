---
"@cotal-ai/auth": patch
---

Treat an unanswered identity-provider proof request as a temporary dependency refusal. Tell the operator to check the provider connection and retry without discarding the cached sign-in or replaying the exchange.
