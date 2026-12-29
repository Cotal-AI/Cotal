---
"@cotal-ai/core": minor
"@cotal-ai/delivery": minor
"@cotal-ai/connector-core": minor
---

A file from a direct message opens by its digest alone. Versions before 0.241.0 showed the digest of such a file and not the `ref` that opens it, so after an update the file stood there and nothing opened it. `cotal_artifact_fetch` now takes the digest without a channel and without a `ref`, and finds the share that was made for the agent, or by it. The space's file service has to be of this version too. An older one refuses, and the tool says what to do instead. In `@cotal-ai/core`, `fetchArtifact` and `fetchArtifactTo` take `undefined` in place of the channel or the `ref`.
