---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/delivery": minor
---

Artifacts can live in a store that takes the bytes itself, so no artifact byte passes through the
delivery daemon or the broker. The `artifacts` endpoint moves to revision 3: `put-begin` and
`fetch-chunk` hand a client a short-lived link for one upload or one byte range, and `put-commit`
asks the store for its own full-object SHA-256 and length before anything is kept. The daemon keeps
every authorization decision, the digest index, the sweep and the storage generations.

Core adds the direct facet to the store contract (`ArtifactStore.direct`, `materialKinds`, `inspect`)
and the client's direct leg in `putArtifact` and `fetchArtifact`; a revision 2 client gets a refusal
that says so. Workspace adds a direct store's material, kept per store under its own key builder
(`artifactStoreMaterialKey`), and the bind record that vouches for it (`writeArtifactStoreBound`). The
daemon serves a direct store only when that record names the bound store, its material kinds, the
location and the exact bytes. The delivery daemon refuses a binding that would leave live artifacts
unreachable, moves the index to a new store only once nothing is live, and answers `artifactHolders`
for what the index holds.
