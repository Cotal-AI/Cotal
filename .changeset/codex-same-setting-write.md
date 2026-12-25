---
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
---

Codex permission commands now distinguish unsent refusals from sent writes with unknown outcomes, respect unresolved settings, and hold a runtime whose app-server exits before a sent write settles.
