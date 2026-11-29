---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
---

Report rejected catalog sessions as `AUTH_REQUIRED` when every selected account needs to sign in again. Keep separate guidance for other catalog failures and keep the last snapshot when a refresh fails.
