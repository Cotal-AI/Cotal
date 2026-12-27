---
"@cotal-ai/connector-core": patch
---

An agent that finishes a workflow step before its session was shown the run's turn learns what to do. `cotal_yield` answered "no turn is active", although a turn was waiting for that session, so the agent asked again or gave up and the run got no result. The refusal now names the waiting turn and says that it is shown once the current turn ends.
