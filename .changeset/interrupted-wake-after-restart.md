---
"@cotal-ai/manager": patch
---

When a Manager ended after it began to wake an agent and before it had recorded the agent's process, that agent could never be woken or removed again. After a restart of the computer, the agent is asleep again, and both work.
