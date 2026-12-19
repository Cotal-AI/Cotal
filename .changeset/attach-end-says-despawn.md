---
"@cotal-ai/manager": patch
---

An attached terminal is now told when the seat was despawned rather than when it exited on its own. Stopping a seat kills its pty, and the attach bridge reported that exit as the agent's own, so `cotal attach` ended with `process-exit` for a despawn and for a child reaped because its parent left. The manager now records what the exit means before causing it.
