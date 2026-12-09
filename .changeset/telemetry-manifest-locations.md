---
"@cotal-ai/cli": patch
---

Telemetry no longer sends manifest agent and channel names. When `team` or `up -f` refused a manifest, each problem's location, such as `(at agents.reviewer)`, reached telemetry with the agent, channel or launch option name in it. Those names are now sent as `<name>`. The local message is unchanged.
