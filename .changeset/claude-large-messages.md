---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code agent without a terminal, the default on Windows, receives a message of more than 16,000 characters, up to the 4 MB its input takes: it gets a turn of its own. Until now such a message stayed queued for good and the agent was never told about it.
