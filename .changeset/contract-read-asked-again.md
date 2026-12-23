---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

A computer on a connection that stalls now and then connects to its spaces sooner. At each start the Manager reads its contracts from the space, and one read that got no answer in time ended the whole start, so the next one began again. It now asks again, and starts no further attempt after a minute. A read that fails for another reason is not asked again.
