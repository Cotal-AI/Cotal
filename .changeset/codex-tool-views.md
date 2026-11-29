---
"@cotal-ai/connector-codex": patch
---

A Codex seat now publishes a view with the arguments of its shell, patch and image calls (`exec_command`, `shell_command`, `shell`, `write_stdin`, `apply_patch`, `view_image`), in direct calls and in calls a code mode script makes, so a client shows the command and each file's diff without knowing Codex's tools. `update_plan` and MCP tools carry no view.
