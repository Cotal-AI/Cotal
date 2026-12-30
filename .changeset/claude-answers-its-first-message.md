---
"@cotal-ai/connector-claude-code": patch
"cotal-ai": patch
---

A new Claude Code agent answers a request or message that was already waiting when it started. It showed the message as taken and stayed idle until somebody wrote again. The same goes for a workflow step that reached the agent while Claude Code was starting, and for messages that waited for a sleeping agent.
