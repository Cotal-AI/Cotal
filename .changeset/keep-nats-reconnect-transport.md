---
"cotal-ai": patch
"@cotal-ai/auth": patch
"@cotal-ai/browser-use": patch
"@cotal-ai/cli": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/core": patch
"@cotal-ai/delivery": patch
"@cotal-ai/linear": patch
"@cotal-ai/manager": patch
"@cotal-ai/pi": patch
"@cotal-ai/registry": patch
"@cotal-ai/runtime": patch
"@cotal-ai/workspace": patch
---

WebSocket and TCP connections now keep their original transport on reconnect even when both run in the same process. Upgrade the NATS client packages together to 3.5.0, which binds the transport to each connection.
