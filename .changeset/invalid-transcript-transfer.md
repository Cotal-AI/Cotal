---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

Keep manager startup and transcript receives working when a transfer contains malformed metadata. The manager reports the invalid record and clears the affected transfer so it can be uploaded again.
