---
"@cotal-ai/connector-jcode": minor
---

Jcode seats now serve native MCP status, mid-turn owner steering, and the `plan` and `fast` agent commands. Native controls read the seat's private `mcp.json` and `mcp_ready` discovery state without exposing commands, paths, or relay tokens; `steer` tags soft interrupts with `soft_interrupt_ids` and retracts uninjected ones atomically with `cancel_soft_interrupts` when a turn ends or is interrupted; `plan` starts Jcode's plan-only turn and `fast` switches the session's service tier through `runtime_commands`; and unsupported `/compact mode`, tool prompts, and agent modes refuse truthfully.
