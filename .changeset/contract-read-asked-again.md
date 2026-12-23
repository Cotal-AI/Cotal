---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

A computer on a connection that stalls now and then connects to its spaces sooner. At each start the Manager reads its contracts from the space, and one read that got no answer in time ended the whole start, so the next one began again. It now asks again for up to a minute. Any other failure still ends the start at once.
