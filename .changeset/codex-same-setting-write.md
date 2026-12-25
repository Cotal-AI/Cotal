---
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
---

Codex permission commands now keep every answered write error unresolved until runtime replacement, refuse unsent changes with their original error code, defer live connector upgrades until admitted setting writes settle, and hold a runtime whose app-server exits before a sent write settles.
