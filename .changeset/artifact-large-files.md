---
"@cotal-ai/core": minor
"@cotal-ai/delivery": minor
"@cotal-ai/connector-core": minor
---

A file can be as large as the space's store takes. A store that takes bytes directly declares its largest object in `ArtifactStoreDirect.maxObjectBytes`; one that declares nothing takes 256 MiB, as does the default store. The `artifacts` endpoint is at revision 4, which bounds `size` and `offset` only as whole numbers of at most 2^53 - 1. An upload of a large file is held longer than an hour, by the time its bytes take. When an upload ends, the daemon empties the uploaded copy, so a direct store needs the new `ArtifactStoreDirectAt.emptyStaged`, and the daemon does not serve a store without it. `cotal_artifact_send` and `cotal_artifact_fetch` read and write a file a piece at a time, and a fetched file gets its name only once its bytes match the digest. In `@cotal-ai/core`, `putArtifact` takes an `ArtifactSource` in place of the bytes, `fetchArtifactTo` hands on each piece as it arrives, `fetchArtifact` refuses a file of more than 256 MiB because it holds it in memory, a commit whose answer was lost is asked for again, and a part of a download that broke off is fetched again.
