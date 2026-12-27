---
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
---

A hosted workflow run goes on after the broker refused its sign-in twice in a row, as can happen while a broker comes back up. The run's own connections were given up for good then, so the run stayed `running` and did nothing more until its Manager was started again. A `spawn`, a `turn` or the notice of a question that starts before the Manager serves again now waits up to a minute for it, where it failed the run at once.
