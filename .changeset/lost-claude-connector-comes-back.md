---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-core": patch
---

A Claude Code agent whose Cotal connector process ended, for example because the computer ran out of memory, comes back on the mesh by itself after about ten seconds, or when its running turn ends, and keeps its conversation. It can sleep again and its turns are recorded again. Before, `cotal ps` listed it as `running` and `mesh offline`, and it received no messages until someone reconnected the server at the agent's terminal. This needs Claude Code 2.1.333 or later and an agent in a terminal, so it does not apply on Windows.

The same holds for the process that wakes such an agent when a message arrives. Without it the agent stayed listed with `no idle wake` and an idle agent did not get its messages. The notice now goes as soon as the process is back, also during a turn.

A helper started for one task (`once`) gets that task at most once, also when its connector process ended during the task and came back, by itself or through a call of a Cotal tool. The task ends as failed and the helper is stopped.
