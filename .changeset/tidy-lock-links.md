---
"@cotal-ai/core": patch
---

Advisory lock acquisition now refuses a dangling symbolic link at the lock path immediately instead of waiting forever.
