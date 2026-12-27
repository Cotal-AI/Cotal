---
"@cotal-ai/manager": patch
---

A hosted workflow run goes on after the broker refused its sign-in twice in a row, as can happen while a broker comes back up. The run's own connections were given up for good then, so the run stayed `running` and did nothing more until its Manager was started again.
