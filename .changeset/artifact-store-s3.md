---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/delivery": minor
---

Artifacts can now be kept in any S3-compatible bucket with the new `s3` store, and their bytes go
straight between agents and the bucket by short-lived link instead of through the delivery daemon or
the broker. The `artifacts` endpoint moves to revision 3: `put-begin` and `fetch-chunk` accept
`accept: ["link"]`, and `putArtifact` and `fetchArtifact` use links when the space's store offers
them. Commit trusts only the bucket's own full-object SHA-256, each link lasts at most 5 minutes and
is never logged, and the daemon tests the bucket before it serves a space and every day. Spaces
without a binding keep the `jetstream` store, unchanged. The store's package,
`@cotal-ai/artifact-store-s3`, is not on npm yet: install it from a Cotal checkout as the artifacts
page describes.
