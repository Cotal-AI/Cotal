---
"@cotal-ai/core": minor
---

A host that edits the grant of a living agent can now cut the agent's read record down to that grant, with `narrowGrantedReads` on its provisioner endpoint. Files, durable joins, mediated history and durable copies then refuse a removed channel without waiting for the agent to connect again. The call only takes away. The host keeps the edit until the call confirms it.

`provisionAgentDurables` takes `currentReads`, which reads the committed grant. It then records only what the request and the grant share, and returns the list it recorded. A provisioner of your own that supports it returns that list from `reissueAcl`.
