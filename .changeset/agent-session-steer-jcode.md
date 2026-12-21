---
"@cotal-ai/connector-jcode": minor
---

A Jcode agent's owner can send words to its session while it works. The Jcode connector serves `session-steer` on Jcode 1.0.0 to 1.11.8, on a daemon the seat launched itself, checked on the bridge's socket before every send, and answers `turn-started` or `inserted` from the injection event that names the request, or `handed-over` on the bridge's reply alone.
