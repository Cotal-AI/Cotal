---
"@cotal-ai/connector-claude-code": patch
---

A managed interactive Claude Code agent that stops at a question about its folder now fails with an error that names the question and the step that clears it. This covers Claude Code's question about MCP servers that the folder declares in its `.mcp.json`, and its question about an extra folder passed with `--add-dir`. Before, the error named a different prompt that did not appear within 15 seconds. Cotal answers neither question for you.
