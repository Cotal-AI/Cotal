---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

Retained agent validation reports the current root credential expiry when that row exists. Managed-agent enrollment reports the grant time plus 90 days as a lower bound on it. An answer with no root omits the field, and a present value that is not a positive safe integer is refused.
