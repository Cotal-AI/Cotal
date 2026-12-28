---
"@cotal-ai/connector-claude-code": patch
"cotal-ai": patch
---

A Claude Code agent that runs without Claude's own terminal now gets the instructions written in its agent file. Before, it joined without them. If the file holds a rule, like asking you before it publishes something, the agent didn't have that rule. On Windows, Claude Code agents that a Manager starts run this way unless you choose Interactive. Agents started before this update get the instructions when they are started again.
