---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-codex": minor
---

An agent's owner can now stop the running turn and send new words in its place in one call. The `agent` endpoint, revision 13, adds `turn-now`: the agent queues the words ahead of everything else, stops only the turn that was running, and starts nothing until that stop answers, so the stop never reaches the new words. A key makes a repeat answer the first answer. Presence shows `agentEndpoint.turnNow` where it is served: Claude Code structured seats, Claude Code plugin seats with an event plane, and Codex.
