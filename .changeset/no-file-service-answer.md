---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
---

In a space that serves no files, `cotal_artifact_send` and `cotal_artifact_fetch` now say that no file service answered, that the request did not run, and whom to ask. Before, they said "no describe reply from artifacts within 10000ms on the ep rail". When a file was posted but its confirmation fails, `cotal_artifact_send` now says not to send the file again, because that would create another post.
