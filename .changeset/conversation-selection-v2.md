---
"@cotal-ai/core": minor
"@cotal-ai/cli": minor
---

A new conversation connected with `cotal_connect` asks to open the files attached in the channels it names, on a mesh that advertises conversation selection version 2. It does not ask to send files unless you select `artifacts`. The person can take it out on the approval page, and the conversation gets exactly what they approve. A conversation approved before this release keeps its access and reconnects without a new approval. After a downgrade, a conversation approved in version 2 needs a new approval.
