---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

`cotal up` printed nothing while it waited for its Manager, and `cotal update` printed nothing when its last step hung. Both now say every 15 seconds that they still wait, and for how long. `cotal up` also names the Manager's log.
