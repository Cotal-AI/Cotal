---
"@cotal-ai/manager": patch
---

A Manager that cannot take back a released agent when it starts leaves that agent running and keeps its record for a later start. It ends the agent's remaining processes only when the agent's custodian has exited or the agent's exit is recorded.
