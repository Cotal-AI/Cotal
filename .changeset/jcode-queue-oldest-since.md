---
"@cotal-ai/connector-jcode": patch
---

Show when the oldest queued message reached a Jcode seat instead of an age that stays on screen while the turn is open.

The roster activity now reads `inbound: 2 automatic queued, oldest since <ISO time>`, the same form the Claude Code seat uses, and leaves the time out when it is unknown.
