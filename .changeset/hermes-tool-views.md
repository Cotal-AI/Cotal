---
"@cotal-ai/connector-hermes": patch
---

A Hermes seat now publishes a view with the arguments of its terminal, file, patch, search and web tool calls, so a client shows the command, the file and each edit's diff without knowing Hermes's tools. `todo` and MCP tools carry no view.
