---
"@cotal-ai/connector-codex": patch
---

A Codex agent whose seat publishes its activity serves `steer`: the owner's words go to the run the event plane shows open, through Codex's `turn/steer` with that run's own turn as `expectedTurnId`. Codex refuses words aimed at a turn that is not the one running, and the owner then gets `failed-precondition` with nothing delivered. A seat that publishes no activity says it serves no `steer`.
