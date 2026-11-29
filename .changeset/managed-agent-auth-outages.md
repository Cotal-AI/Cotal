---
"cotal-ai": patch
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

Keep online managed seats connected during a short auth service outage without extending the lifetime of their exchange bearers, and read the optional `refusal` (`"definitive"` | `"transient"`) field on HTTP 401 and 403 exchange error bodies with error-text fallback.
