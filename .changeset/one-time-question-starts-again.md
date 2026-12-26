---
"@cotal-ai/core": patch
"@cotal-ai/seat": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/manager": patch
---

When Claude Code shows its one-time question about compacting long sessions, a Manager that runs agents in its own terminals ends that start and starts the agent once more by itself, so you don't have to launch it again. If the question comes back, or the second start fails, the error says so.
