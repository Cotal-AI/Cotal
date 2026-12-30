---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

The background service now moves a Manager with running agents to the installed version on macOS and Windows too. Once every agent has been idle for a minute, they go to sleep, the Manager moves, and they wake in their conversations. An agent that works, or that cannot sleep without losing work, keeps the Manager as it is, and `cotal daemon status` names it.
