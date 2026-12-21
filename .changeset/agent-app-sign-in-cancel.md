---
"cotal-ai": patch
---

The background service can now cancel an agent app's sign-in that is waiting for the browser. It names each sign-in when it starts, and a cancel naming that sign-in stops the app's own login and answers whether it was cancelled, had already finished, or was never started. A cancel for another sign-in stops nothing.
