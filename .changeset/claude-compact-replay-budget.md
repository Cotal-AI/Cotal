---
"@cotal-ai/connector-claude-code": patch
---

Use the bounded Compact deadline for both replay and completion. Claude Code can summarize before acknowledging the command, so the ordinary turn replay deadline must not stop it early.
