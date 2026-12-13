---
"@cotal-ai/connector-claude-code": patch
---

Fix the Claude Code hooks module so that Claude Code loads it. In 0.205.0 and 0.205.1 Claude Code refused the whole module at start, so none of its hooks ran: a connected conversation got no native turns, steering, interrupts or incoming-message delivery. The hold's state write is now a plain function, and the plugin declares its saved state in `types/index.d.ts`, which the installed plugin carries.
