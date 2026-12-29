---
"@cotal-ai/core": minor
"@cotal-ai/delivery": patch
---

A file over 256 MiB is not reported as saved any more when its first pieces were removed while another file service held the space. The upload is refused at the next piece or at the end, no piece of it stays behind, and the sender begins a new one. While the store does not answer whether the pieces are still there, the upload is kept and the same request can be sent again. An `ArtifactStore` of your own that has `uploads` now also needs `holdsBlock` there.
