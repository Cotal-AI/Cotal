---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

When an update stops and its repair fails too, Cotal names the version that is in use. The error, the update lines of `cotal --version` and the reason for paused automatic updates named the version that npm installed first, which can be many releases older.
