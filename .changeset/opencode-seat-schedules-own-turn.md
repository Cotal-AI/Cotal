---
"cotal-ai": minor
"@cotal-ai/core": minor
"@cotal-ai/lang": minor
"@cotal-ai/runtime": minor
"@cotal-ai/manager": minor
"@cotal-ai/auth": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-opencode": minor
---

A managed OpenCode v2 seat can schedule a workflow turn in its own conversation. It uses `participant()` to bind itself and passes that handle to `turn()`. A wake whose deadline passes while the Manager is down is not delivered.
