---
"@cotal-ai/cli": patch
---

`cotal service install` now refuses a user unit folder it cannot look inside before it creates a service instance, so the first attempt names the reason and leaves nothing behind.
