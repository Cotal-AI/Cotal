---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

When the config folder is a symlink, the first connector install now gives npm the physical paths. This prevents a later update from reinstalling every built-in because the lock points to a retired copy.
