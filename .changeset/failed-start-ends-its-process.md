---
"@cotal-ai/manager": patch
---

An agent start that fails after its process was launched ends that process before the agent's credentials are retired. On an open mesh, or with a terminal that the Manager holds itself, the process could stay without an agent in the list. When the broker does not confirm the agent's slot, the start tries once more before it fails. The Manager's log names the reason and the lifecycle of every start that is rolled back.
