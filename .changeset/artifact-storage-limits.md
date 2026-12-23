---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/delivery": minor
---

A space can limit how many bytes of files it stores: for the whole space, for each owner, or for one owner. `put-begin` refuses a file past the limit and says how much is used. A limit removes no file, and an upload that has begun always finishes. The delivery-admin read `artifactUsage` answers how many files and bytes each owner keeps.
