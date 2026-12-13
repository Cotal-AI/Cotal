---
"@cotal-ai/cli": patch
---

`cotal service install` now refuses a PATH, working folder or CLI entry the unit cannot use before it creates a service instance, so the first attempt names the reason and leaves nothing behind.
