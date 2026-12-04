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
"@cotal-ai/workspace": patch
---

Managers, launched agents, and broker maintenance connections keep the mesh's recorded TLS requirement. A TLS-required mesh refuses a plaintext broker even when its recorded address begins with `nats://`.
