---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
---

After a broker restart that did not go through `cotal up`, agents, `cotal send` and `cotal who` say that the presence bucket is missing and that `cotal up` creates it again. They named a broken store or only "stream not found" before.
