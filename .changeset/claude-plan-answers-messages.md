---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code agent without a terminal that was started in `plan` now answers Cotal messages. Until now Claude Code asked its owner before each answer. Tools that start agents, run workflows, call other services or move files still ask. While such an agent waits for its owner's answer, the agent list now says so and names the tool.
