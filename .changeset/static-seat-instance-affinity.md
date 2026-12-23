---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/manager": patch
---

Static managed seats now send self lifecycle and workflow-turn calls directly to the Manager that launched them.

New credentials replace the six baseline self class routes with exact instance routes, while old class-only credentials retain their existing behavior.
