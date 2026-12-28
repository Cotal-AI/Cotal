---
"@cotal-ai/runtime": patch
---

A workflow turn that a permit refuses leaves a pending handoff to the next turn, so that turn still says who handed over to it. A handoff turn that a Manager had accepted when the run's host stopped is submitted again with the same content and goes on. The Manager refused it as a different submission before. An `ask` that is cancelled while its deadline passes ends as cancelled and not as expired.
