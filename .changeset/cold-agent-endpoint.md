---
"@cotal-ai/connector-core": patch
"@cotal-ai/core": patch
---

Other requests can run while an agent prepares its commands for the first time. Every command is validated before all are registered together, and registration is refused once shutdown begins.
