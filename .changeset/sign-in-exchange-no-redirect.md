---
"@cotal-ai/auth": patch
---

The sign-in exchange no longer follows redirects. When the auth service or the pinned exchange answers with a redirect, sign-in stops and names the address it was sent to, and nothing is sent there. Every other answer is handled as before.
