---
"@cotal-ai/cli": patch
---

An update of an older stack no longer leaves its Manager refusing new agents. The update asks the Manager to prepare a stop that keeps the agents, and gives up after ten seconds. When an agent was starting at that moment, or the request was lost, the Manager kept the request and refused every new agent until it restarted. The update now takes the request back until the Manager confirms it, for up to a minute, and says so when the Manager does not.
