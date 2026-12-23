---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/delivery": minor
---

A space can limit how many bytes of files it stores: for the whole space, for each owner, or for one owner. `put-begin` refuses a file past the limit with one sentence that carries no amount. A limit removes no file, and a commit is not checked against it. The delivery-admin read `artifactUsage` tells an operator how many files and bytes each owner keeps, and how many bytes its uploads that have begun and not ended declare.
