---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

`cotal down` stops a Manager that a Cotal version before 0.37.0 started and that still runs after the update. It refused with "cannot publish the manager stop request: stop reservation marker is not this manager's" and left the Manager running, and `cotal up` refused too, because it needs that stop first.
