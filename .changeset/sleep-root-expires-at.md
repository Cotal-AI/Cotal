---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
"@cotal-ai/manager": patch
---

Managers can read a root credential expiry when one is supplied, while stock auth keeps v1 HTTP responses unchanged. The local auth authority can read the retained agent's current root expiry without minting a credential. Readers reject an expiry that is not a positive safe integer in epoch milliseconds.
