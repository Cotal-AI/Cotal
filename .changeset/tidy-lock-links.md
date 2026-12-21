---
"@cotal-ai/core": patch
---

Advisory lock acquisition now refuses a dangling symbolic link at the lock or reclaim path immediately instead of waiting forever.
