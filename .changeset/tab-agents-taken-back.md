---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
"@cotal-ai/herdr": patch
"@cotal-ai/orca": patch
"@cotal-ai/cmux": patch
---

Agents in Herdr, Orca and cmux tabs survive a restart of the stack. After `cotal down` and `cotal up` the Manager lists them again, and `cotal down --with-agents` ends them. Before, the restarted Manager took away their access and left the program running in its tab. The Manager now records the agent's own process, so this also works when the tab program was closed or started again. A stop also ends what that process started in its tab, such as OpenCode's server. The agents of a Herdr session end with it when you stop that session yourself. A stack started without `--runtime` takes back agents of every runtime, tmux included. On an open space no agent is taken back, as before. `cotal team boot` there names the agents that can still run in their tabs, tmux included, and asks before it starts the team again. On other spaces it now asks only about agents that an earlier version started in these tabs, and about agents in a runtime that keeps no record of their process. Agents that an earlier version started in these tabs are not taken back, and Windows records no process, so there the tabs stay as before.
