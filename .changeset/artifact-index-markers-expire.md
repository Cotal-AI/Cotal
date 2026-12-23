---
"@cotal-ai/cli": patch
"@cotal-ai/core": patch
"@cotal-ai/delivery": patch
"cotal-ai": patch
---

The records of deleted artifact rows no longer stay for good. Each deleted row of the artifact index left a small marker behind, and nothing removed it. The markers now expire after a day, and the delivery daemon gives the markers from before a lifetime too. A new or restored space has the setting for this from the start. In a space that exists already, `cotal up` turns it on when it starts the space's broker, except where it resumes a preserved stop such as `cotal down --preserve-state` makes, and on a running mesh that no service stack manages. Until then a space works as before and its markers stay. A bucket scan also no longer waits for good when the last entry it was to read expires first.
