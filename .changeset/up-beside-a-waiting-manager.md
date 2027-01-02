---
"@cotal-ai/manager": patch
---

`cotal up` starts the delivery daemon beside a manager that is still waiting for it. When both had
ended without a stop, `cotal manager start` waited for the delivery daemon, and `cotal up` took that
waiting manager for an old build and exited 1 until the manager gave up.
