---
"@cotal-ai/core": patch
---

A process that imports `@cotal-ai/core` no longer loads Node's HTTP client at start. It is loaded with the first direct artifact upload, which saves 1.7 MB in every agent and command.
