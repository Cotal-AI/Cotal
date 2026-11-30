---
"@cotal-ai/manager": patch
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
---

A manager that stops while it is retrying a released workflow run continues that recovery on its next boot, waits for a rate-limit answer from the authority or the identity provider, including a body that is not JSON, and stops at once when the authority says the request is not implemented.
