---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
---

A conversation that is already connected can find its connection again. When a person interrupted `cotal_connect`, the connection could still come up while its `connection_id` never reached the conversation. The next `cotal_connect` was refused with "disconnect it before connecting again", which needs that ID. The refusal now names the connection's name, space and `connection_id`, so the conversation can use it or disconnect it.
