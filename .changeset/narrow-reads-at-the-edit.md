---
"@cotal-ai/core": patch
---

A host that edits the grant of a living agent can now cut the agent's read record down to that grant at once, with `narrowGrantedReads` on its provisioner endpoint. Files, durable joins, mediated history and durable copies then follow the edit without waiting for the agent to connect again. The call only takes away. `provisionAgentDurables` takes `currentReads`, so provisioning that runs next to an edit records the committed list.
