---
"@cotal-ai/desktop": patch
---

On Linux, other users on the computer can no longer stall the app's system updater by holding its install lock: only root can open the lock file now, and an existing lock file is narrowed the next time the updater runs.
