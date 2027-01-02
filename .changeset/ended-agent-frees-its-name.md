---
"@cotal-ai/manager": patch
---

An agent that ended with its Manager and can't be started again no longer keeps its name: the name is free once the sign-in service has confirmed that the agent is retired. In a space with sign-in, a new agent under that name was refused for good, and neither `cotal stop` nor `cotal wake` found the old one. This happened after a system stop, a killed Manager or a computer restart. On Windows it concerned every Claude Code agent.
