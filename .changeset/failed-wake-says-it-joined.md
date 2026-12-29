---
"@cotal-ai/manager": patch
---

When a wake fails after the agent has already joined the mesh, the reply now says that the agent may have read waiting messages and acted on them before it was stopped. Before, it only said that the agent stays asleep, which reads as if nothing had happened.
