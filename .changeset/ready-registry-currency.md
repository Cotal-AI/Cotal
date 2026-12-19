---
"@cotal-ai/core": minor
"@cotal-ai/registry": minor
"@cotal-ai/cli": minor
"@cotal-ai/workspace": minor
---

Prepare registry-backed class calls to verify the answering instance after its reply.
The dormant resolver can carry an issuance epoch for a class-callable endpoint. Calls prefer an authorized instance bind, then use a fresh registry read for class replies. Registry serving and visibility activation remain unchanged.
When a class reply cannot be verified, the CLI reports its stated outcome and tells operators to inspect an executed command before retrying.
