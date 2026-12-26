---
"@cotal-ai/core": patch
---

In a space that serves no files, `cotal_artifact_send` and `cotal_artifact_fetch` now say that no file service answered, that the request did not run, and what to do next. Before, they said "no describe reply from artifacts within 10000ms on the ep rail".
