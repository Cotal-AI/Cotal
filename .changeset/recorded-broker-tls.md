---
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/pi": patch
---

A mesh recorded as requiring TLS refuses plaintext brokers during manager startup, agent connections, auth service operation, and store maintenance, even when its address starts with `nats://`.
