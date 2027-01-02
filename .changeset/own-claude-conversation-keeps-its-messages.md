---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code conversation that you started yourself and connected to Cotal keeps getting its messages after the process that brings them ended, for example because the computer ran out of memory. The plugin starts that process again after about ten seconds, and messages that arrived in between are delivered then. Before, an idle conversation was no longer told about new messages until Claude Code was reopened. The process that carries your requests from Cotal to the conversation comes back in the same way (not on Windows, where it doesn't run).
