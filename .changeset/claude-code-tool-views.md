---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code seat now publishes a view with the arguments of its file, shell, search and web tool calls (`Bash`, `Read`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `Glob`, `Grep`, `LS`, `WebFetch`, `WebSearch`, `ExitPlanMode`), so a client shows the command, the file and the edit's diff without knowing Claude Code's tools. To-do and task tools and MCP tools carry no view.
