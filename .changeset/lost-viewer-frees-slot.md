---
"@cotal-ai/manager": patch
"cotal-ai": patch
---

When all terminal sessions of a Manager are in use, it now ends sessions whose viewer has lost its connection and not come back, so the next attach finds a place. Before, such a session could hold its place until the agent or the Manager stopped. The agent keeps running, and a viewer that is connected keeps its session. A viewer that comes back in the moment its session ends can attach again.
