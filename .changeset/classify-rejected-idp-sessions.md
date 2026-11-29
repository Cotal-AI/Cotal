---
"@cotal-ai/auth": patch
"@cotal-ai/workspace": patch
---

Report AUTH_REQUIRED when the identity provider rejects a cached sign-in. Keep that rejection distinct from an unanswered request and from having no saved sign-in.
