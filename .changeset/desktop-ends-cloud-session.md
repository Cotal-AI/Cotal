---
"@cotal-ai/auth": patch
"cotal-ai": patch
---

Signing out on this computer only now also asks Cotal Cloud to end the app's Cloud sessions before the computer forgets the sign-in. This covers the desktop app's "Sign out on this computer only" and `cotal logout --local`, with the service running, stopped or absent. The call is `POST /api/auth/handoff/sessions/end` to the address the sign-in is saved under, sent once with the sign-in and no body, and it waits at most 5 seconds. The sign-out finishes whatever the answer is, and also with no network. It asks for no new one-time code, and only a sign-in saved under a Cotal Cloud address makes the call. `cotal logout --local` now says for a Cotal Cloud sign-in that the provider session is kept and that the call was tried once, and its help and docs say "without needing the provider". This is built on a recommendation to the app's owner, whose decision is still pending, and it is meant to land with or after the change that makes the app open Cloud pages.
