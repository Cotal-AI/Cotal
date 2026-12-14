---
"@cotal-ai/core": patch
"cotal-ai": patch
---

Cotal now flushes its private records, such as sign-in and update state files, to disk when it saves them, so a power cut right after a save is less likely to leave one empty or missing.
