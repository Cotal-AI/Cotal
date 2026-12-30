---
"@cotal-ai/delivery": patch
---

The file service no longer begins to share a file once the request's own time limit has passed. Such a request answers `deadline-exceeded` and nothing is shared. Until now a request that waited for its file could still share it long after its caller had stopped waiting.
