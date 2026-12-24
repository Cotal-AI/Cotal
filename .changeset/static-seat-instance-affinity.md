---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/manager": patch
"@cotal-ai/workspace": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/pi": patch
---

Static managed seats on connector builds that declare support now send self lifecycle and workflow-turn calls directly to the Manager that launched them.

New credentials replace the six baseline self class routes with exact instance routes, while old class-only credentials retain their existing behavior.
