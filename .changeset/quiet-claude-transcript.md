---
"@cotal-ai/connector-claude-code": patch
---

Claude Code event recovery reuses its transcript position so retries do not reread the whole conversation.
