---
"@cotal-ai/core": patch
---

A long-lived client keeps working after the service instance it called is replaced. A call that names no instance and ends `unavailable` marked `not-executed` drops its cached service handle, resolves again and calls once more within the same deadline.
