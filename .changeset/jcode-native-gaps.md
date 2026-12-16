---
"@cotal-ai/connector-jcode": minor
---

Jcode seats now serve native MCP status and the `plan` and `fast` agent commands. Native controls read the seat's private `mcp.json` and `mcp_ready` discovery state without exposing commands, paths, or relay tokens; `plan` starts Jcode's plan-only turn and `fast` switches the session's service tier through `runtime_commands`; and unsupported owner `steer`, `/compact mode`, tool prompts, and agent modes refuse truthfully.
