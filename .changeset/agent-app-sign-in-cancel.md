---
"cotal-ai": patch
---

The background service can now cancel an agent app's sign-in that is waiting for the browser. It names each sign-in when it starts, and a cancel naming that sign-in stops the app's own login and answers whether it was cancelled or had already finished, or that it doesn't know that sign-in, because it never started it or no longer remembers it. A cancel for another sign-in stops nothing.
