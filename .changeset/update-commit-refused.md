---
"@cotal-ai/cli": patch
---

An update that moves an older stack cleans up when the Manager refuses to stop its agents. Before, delivery stayed stopped and the Manager refused every new agent, while the update said that the agent host stays on its version. Now delivery starts again and the Manager takes new agents. If the Manager had already begun to stop its agents, the update says that it did not finish. A new installation that is not complete is noticed before the agents are stopped.
