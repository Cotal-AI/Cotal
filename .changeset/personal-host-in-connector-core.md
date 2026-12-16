---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-codex": patch
---

The personal conversation host now lives in connector-core, so other connectors can use it for chats a person opens themselves.

Codex keeps the same host and behaviour; it supplies its own rollout publisher to the shared host.
