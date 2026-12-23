---
"@cotal-ai/core": patch
"@cotal-ai/delivery": patch
"cotal-ai": patch
---

The records of deleted artifact rows no longer stay for good. Each deleted row of the artifact index left a small marker behind, and nothing removed it. The markers now expire after a day. `cotal up` changes the index buckets of a space that exists already, and the delivery daemon gives the markers from before a lifetime too. A bucket scan also no longer waits for good when the last entry it was to read expires first.
