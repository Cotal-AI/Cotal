---
"cotal-ai": patch
"@cotal-ai/core": patch
---

A host's first start after an update revokes its superseded credential rows with one request for each row. Before, it read every row a second time, although it had just read the whole set, so a host with thousands of old rows took about twice as many requests on a slow link. A row that changes in between is still read again before it is revoked.
