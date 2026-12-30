---
"@cotal-ai/connector-opencode": patch
---

An OpenCode 2 agent's list of Cotal tools now follows its rights while it runs. On a host that checks rights live, the list was built once before the agent signed in, so tools for files, starting agents, workflows and tags stayed missing.
