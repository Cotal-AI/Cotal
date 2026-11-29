---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-core": patch
---

Managed Claude seats in `default` and `acceptEdits` can use basic mesh tools and yield their workflow turn without an approval prompt, while role requests, agent management, and service calls still follow Claude's permission settings.
