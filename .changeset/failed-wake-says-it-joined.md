---
"@cotal-ai/manager": patch
---

When a wake fails after the Manager has seen the agent join the mesh, the reply now says that the agent may have read waiting messages and acted on them. Before, it only said that the agent stays asleep, which reads as if nothing had happened.
