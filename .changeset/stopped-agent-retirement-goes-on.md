---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
"@cotal-ai/manager": patch
---

When a Manager of a signed-in space stops an agent, or an agent ends by itself, while the service can't be reached, the Manager now goes on until the service has retired that agent, also after the Manager restarts. The retirement was tried once, and after a restart it was forgotten: the agent stayed active at the service, and its name could not be used again. The name now stays reserved until the retirement is confirmed and the agent's process has ended, also after a restart.

When a Manager ends an agent of a space whose sign-in service runs on the same computer, it now revokes only that agent's own access, and only while that Manager holds it. It revoked by name, so a late repeat, or a start that was refused, could take the access of another agent with the same name.
