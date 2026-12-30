---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

In a signed-in space, a terminal from `cotal attach` stays with the agent it was opened for. When that agent was replaced by a new one of the same name while your connection was down, the terminal now ends and says so. Before, it opened again in the new agent.
