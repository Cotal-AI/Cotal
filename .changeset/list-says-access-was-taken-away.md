---
"@cotal-ai/manager": patch
---

`cotal ps` says when an agent's access was taken away. Such an agent leaves the mesh, but its program keeps running on
the computer. The Manager now asks the space about an agent that has been off the mesh for two minutes and cannot renew
its sign-in, and the list gives the answer with the command that stops the program. The Manager stops nothing by itself.

Keep an agent running when the service has no record of it. Before, a Manager that started again stopped such an agent
and deleted its sign-in files, for example when the service had been restored from a backup older than the agent.
