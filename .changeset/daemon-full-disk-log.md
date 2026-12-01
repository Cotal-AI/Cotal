---
"cotal-ai": patch
"@cotal-ai/manager": patch
"@cotal-ai/core": patch
---

On a full disk the background service no longer fails a request while writing its own log, its log keeps the latest output instead of the first 64 KiB, the app shows the disk-full message without a terminal step, and status reports the free space the service can actually write.
