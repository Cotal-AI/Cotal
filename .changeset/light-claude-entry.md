---
"cotal-ai": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
---

The CLI and the Manager load the Claude Code connector without the tool code that only a running agent uses, as they did before 0.243.0.
