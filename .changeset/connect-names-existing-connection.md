---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
---

A conversation that is already connected can find its connection again. When a person interrupted `cotal_connect`, the connection could still come up while its `connection_id` never reached the conversation. The next `cotal_connect` was refused with "disconnect it before connecting again", which needs that ID. The refusal now names the agent's current name, its space and the `connection_id`, so the conversation can use the connection or disconnect it. While several Claude Code conversations are bound to one connector, the refusal names no connection.
