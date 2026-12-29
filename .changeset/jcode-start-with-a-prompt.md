---
"@cotal-ai/connector-jcode": patch
"cotal-ai": patch
---

Starts Jcode agents that get a first task also when the model takes its time. Before, such a start was refused with "session not ready" although the agent had already joined.
