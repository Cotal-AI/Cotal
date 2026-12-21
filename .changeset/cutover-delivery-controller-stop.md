---
"@cotal-ai/cli": patch
---

After `cotal update` moves a local agent host to the installed release, `cotal status` reports the
delivery responder as bound, which is what `cotal status --components` reports at the same moment.
When the stack's delivery member is running and the delivery record is that member's own process,
the update's Plane-3 fence stops and starts it through the service controller, so the stack's
delivery record keeps naming the process that serves. A stack whose delivery member is not running,
or whose delivery record names another process, is handled as it was before this change.
