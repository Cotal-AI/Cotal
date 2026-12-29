---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code agent without a terminal, the default on Windows, no longer goes offline when a message reaches it while Claude Code runs a turn of its own for more than eight seconds, such as after a background command ended. The message is answered after that turn.
