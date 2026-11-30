---
"@cotal-ai/connector-codex": patch
---

`cotal setup` for Codex now replaces a `cotal-mesh` marketplace registered from another source, such as the repository added with `codex plugin marketplace add Cotal-AI/Cotal`. Setup used to fail with "Codex did not install cotal@cotal-mesh", and running it again did not help.
