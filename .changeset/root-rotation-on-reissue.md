---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

A same-lifecycle credential reissue in a policy-enabled space can now rotate the lifecycle's root credential, and nothing calls it yet. The head moves its current root id by a revision-pinned compare-and-swap before the replacement is released, and any change other than a pure widening revokes the superseded root rows without dropping a live connection. The core export `headRotateCurrentRootCredential` takes a `headRevision`, the revision of the head read the caller decided on, and refuses with a conflict when the head is at another revision.
