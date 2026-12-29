---
"@cotal-ai/auth": patch
"@cotal-ai/manager": patch
---

A computer checks with the sign-in service before it reads or changes an agent's skills for its owner. When that service was slow or away, the owner was told that they have no permission. The request is now refused as `unavailable`, with a sentence that says the check could not be made and to try again. A refusal by the service itself stays `permission-denied`.
