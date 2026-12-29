---
"@cotal-ai/connector-core": minor
---

A hosted service's own tools can send a file that the service holds, with `sendFile`, and end a share with `endFileShare`. Both run the flow of `cotal_artifact_send` and `cotal_artifact_unshare` as the connection's agent. A host tool can also carry `meta`, which reaches the client as the declaration's `_meta`.
