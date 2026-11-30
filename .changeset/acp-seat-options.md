---
"@cotal-ai/acp": patch
"@cotal-ai/workspace": patch
---

An ACP thread that drives a running agent shows the agent's own settings as config options after the launch options, under `seat.` ids, and a change there goes to the agent. A setting that applies from the next turn shows the value the next turn runs and says which value this turn runs. A locked setting shows only its value with the agent's reason. A write the agent has not confirmed is said in the description. On/off settings are offered only to clients that advertise boolean config options. A change made at the agent's own terminal shows in the thread. `AgentCallFailed` carries the reply's `outcome`, and the owner-session `Mesh` can read an agent's settings counter.
