---
"@cotal-ai/auth": minor
---

Let a host tell a removed agent that it was removed. With `removedAgentAnswers: true`, an `/exchange` with the secret of a removed agent answers `AGENT_REMOVED` with the lifecycle ID and the time, and `AGENT_STATE_UNAVAILABLE` when that can't be read. Every other caller keeps the uniform refusal. The option is off by default. Records are deleted within 30 days, and `eraseRemovedAgents` deletes those of one owner or of a space.
