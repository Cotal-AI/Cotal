---
"@cotal-ai/manager": patch
---

An agent keeps its conversation when its persona file was edited, moved or deleted while it ran. `cotal sleep` refused such an agent, and one whose program ended by itself was removed together with its conversation. `cotal wake` asks for the original file and names it. To use the changed file, start a new agent from it.
