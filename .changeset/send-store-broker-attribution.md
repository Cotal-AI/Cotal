---
"@cotal-ai/cli": patch
---

When a broker refuses a send for insufficient storage, report a local store path or cap only if the local stack or its start record belongs to that broker. A server override no longer borrows the original broker's details.
