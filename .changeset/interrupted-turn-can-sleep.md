---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code agent whose turn a person interrupted, with Escape for example, can be put to sleep. Before, it was shown as idle, but `cotal sleep` said that its turn was active until its next turn had ended, and `cotal update` waited for it.
