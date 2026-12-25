---
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
---

Codex permission commands now respect unresolved writes, refuse unsent changes without reporting that they may have started, and hold a runtime whose app-server exits before a sent write settles.
