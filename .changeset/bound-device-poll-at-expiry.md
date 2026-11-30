---
"@cotal-ai/auth": patch
---

Stop an unanswered device approval request at the code's expiry rather than waiting for the full provider request timeout. Keep the provider-unavailable error and save no session.