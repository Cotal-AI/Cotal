---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/manager": patch
---

A Claude Code agent that has had no turn can go to sleep, and it wakes in a new conversation. Before, `cotal sleep` refused until its first turn, so `cotal update` waited for such an agent and could not move the Manager.
