---
"@cotal-ai/core": minor
---

`fetchArtifact`, `beginPut` and `commitPut` can now be cancelled with an `AbortSignal`, passed as `{ signal }` in a new optional last argument. Once the signal aborts, the call rejects with the signal's reason, sends no further endpoint call or `fetch-chunk`, and stops a range request that the store has not answered. A call without a signal behaves as before.
