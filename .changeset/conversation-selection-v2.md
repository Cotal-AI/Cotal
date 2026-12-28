---
"@cotal-ai/core": minor
"@cotal-ai/cli": minor
---

A conversation connected with `cotal_connect` can now be approved to open files and send none, on a mesh that advertises conversation selection version 2. The request itself asks for the same as before, so what the approval page offers from the start does not change. The conversation gets exactly what the person approves. A conversation approved before this release keeps its access and reconnects without a new approval. After a downgrade, a conversation approved in version 2 needs a new approval.
