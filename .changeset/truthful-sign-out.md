---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

Desktop reports when saved conversation access could not be retired at sign-out. Cotal refuses redirects from the provider's sign-out endpoint and keeps the local sign-in if revocation was not confirmed.
