---
"cotal-ai": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/pi": patch
---

`cotal status` is about a quarter of a second faster once the connectors are installed. The CLI and the Manager load a connector's entry without the tool code that only a running agent uses.
