---
"@cotal-ai/seat": minor
"@cotal-ai/manager": patch
---

On Linux, agents that a background-service Manager hands over when it stops on its own now keep running until the next Manager of the same instance takes them back, instead of stopping ten minutes later. A Manager that crashes or is killed still leaves its agents to stop after ten minutes.
