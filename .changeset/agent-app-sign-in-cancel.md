---
"cotal-ai": patch
---

The background service can now cancel an agent app's sign-in that is waiting for the browser. It names each sign-in when it starts, and a cancel naming that sign-in stops the app's own login and answers whether it was cancelled or had already finished, or that it doesn't know that sign-in, because it never started it or no longer remembers it. A cancel for another sign-in stops nothing.

An agent app's installer, its Codex replacement, its update or removal, its sign-in or its version read that exits by itself, while a process it started still holds its output, now reports how it exited once that output closes. Until now, if that process held the output past the time limit, the run was reported as timed out, and a version read showed no version. A process in another session that never closes the output still keeps the run waiting, as before.
