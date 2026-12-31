---
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
---

Add an opt-in checked route for calling one known service instance on an existing agent connection. The route checks current grants before dispatch and effects and keeps a durable one-use dispatch claim. It is off by default.
