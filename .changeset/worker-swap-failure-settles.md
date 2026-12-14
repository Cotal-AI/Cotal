---
"cotal-ai": patch
---

When an update cannot replace the background service's worker, the old worker stays fenced until it has answered and is then resumed once, and the update no longer reports it as serving before that.
