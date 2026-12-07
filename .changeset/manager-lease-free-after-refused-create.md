---
"@cotal-ai/manager": patch
---

A Manager that starts just as its predecessor's lease row goes away now starts, where it used to exit with "could not acquire the manager lease ... wrong last sequence". When its first claim on the lease is refused and the row is gone by the time it looks, it claims the lease again, at most twice more. A lease a live Manager holds is still refused.
