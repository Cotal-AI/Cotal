---
"@cotal-ai/core": minor
"@cotal-ai/delivery": patch
---

What a cut upload of a large file left in the store is removed at the latest an hour after the upload began, plus the time its size may take, also when the file service was started again in between. A piece that reaches the store only after that is found and removed within about four days. It stayed for good before. An `ArtifactStore` of your own that has `uploads` now also needs `endsAt` there, `putBlock` gets that time, and `list` has to name an upload that has lost its first block too.
