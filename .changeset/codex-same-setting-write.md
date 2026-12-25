---
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
---

Codex permission commands now distinguish rejected requests from ambiguous write failures, respect unresolved settings, and hold a runtime whose app-server exits before a sent write settles.
