---
"@cotal-ai/connector-claude-code": patch
"cotal-ai": patch
---

A Claude Code agent that runs without Claude's terminal gets the instructions written in its agent file. Before, it joined without them. On Windows this was so for every agent that Cotal started with Claude Code since 0.229.0, unless you chose Interactive. If such a file holds a rule, like asking you before it publishes something, the agent didn't have that rule. Agents started before this update get it when they are started again.
