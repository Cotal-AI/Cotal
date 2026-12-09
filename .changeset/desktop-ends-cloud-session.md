---
"@cotal-ai/auth": patch
"cotal-ai": patch
---

Signing out on this computer only now also asks Cotal Cloud to end the Cotal Cloud pages' session in the desktop app, once, before the computer forgets the sign-in. This covers the desktop app's "Sign out on this computer only" and `cotal logout --local`, and the sign-out finishes whatever Cloud answers, with or without a network.
