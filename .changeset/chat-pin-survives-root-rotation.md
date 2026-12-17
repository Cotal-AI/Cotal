---
"@cotal-ai/auth": patch
---

A chat session now stays valid when its parent's root credential is rotated by a pure widening, and ends when any other reissue rotates it. The session's parent pin records a digest of the parent head without its root stamp and the id of the parent's root credential. The check accepts a newer head revision only when that digest still matches and the pinned root row is still active, which a pure widening keeps and every other reissue revokes.
