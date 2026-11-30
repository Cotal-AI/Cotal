---
"@cotal-ai/connector-jcode": patch
---

A Jcode seat answers `usage` with its context on Jcode 0.99.0. That Jcode sends no context budget with a call, so the seat answered with no numbers after every turn; it now reads the model's context window from Jcode's `info` runtime command while the session is idle, at a model change and at each turn's end, and counts the last call against it.
