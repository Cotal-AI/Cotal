---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-codex": patch
---

A Codex agent now ties each owner turn to the run its event plane shows it in, so `sent` lists the turn with that run and an ACP thread's `session/load` places the owner's words just before their run. The command lane hands a connector each turn's own id (`AgentTurn.id`). Codex matches the turn `turn/start` answered with to the run its rollout's `task_started` opened, in either order. A run that is not an owner's turn ties nothing.
