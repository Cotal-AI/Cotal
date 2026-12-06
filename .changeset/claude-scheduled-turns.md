---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code turn that a scheduled prompt starts, such as each round of `/loop` or a scheduled wakeup, now publishes its events. Before, such a turn opened no run and none of its work reached the session's event channel.
