---
"@cotal-ai/auth": patch
"@cotal-ai/core": minor
"@cotal-ai/manager": patch
"cotal-ai": minor
---

A host can give a channel back to a running agent, up to what the agent was started with (`restoreGrantedReads`).

When a Manager or the auth service ends an agent, its read record is marked, and as long as that record exists no write opens it again. A start that is repeated in that time and asks for channels is refused: wait until the agent has ended, then start it again.
