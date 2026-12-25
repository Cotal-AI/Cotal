---
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
---

Codex permission writes now keep every answered post-send error unresolved until runtime replacement, preserve set-option refusal codes for unsent changes, report taken permissions commands as refused for unsent changes, keep confirmed commands successful and unanswered commands unknown, defer live connector upgrades until admitted setting writes settle, and hold a runtime whose app-server exits before a sent write settles.
