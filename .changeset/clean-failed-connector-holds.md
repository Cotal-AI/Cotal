---
"@cotal-ai/workspace": patch
---

Failed writes of new connector holders no longer leave incomplete records that prevent old connector copies from being cleaned up.

If the incomplete record cannot be removed, Cotal reports both the write and cleanup errors.
