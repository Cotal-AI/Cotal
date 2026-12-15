---
"@cotal-ai/core": patch
"@cotal-ai/registry": patch
"@cotal-ai/auth": patch
"@cotal-ai/manager": patch
"@cotal-ai/connector-core": patch
---

An agent can read what its grants allow, and whether a visible Manager or endpoint command is available, before it acts. The read starts no worker and calls no endpoint.

An agent asks with the `cotal_preflight` tool. The registry's `endpoints` request takes an optional `preflight` mode and the Manager's `spawn` request an optional `checkOnly` mode, and neither adds a permission row.
