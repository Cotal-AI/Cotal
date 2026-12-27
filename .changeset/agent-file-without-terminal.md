---
"@cotal-ai/connector-claude-code": patch
"cotal-ai": patch
---

A Claude Code agent that runs without Claude's terminal gets the instructions written in its agent file. Before, it joined without them. On Windows that was so since 0.229.0 for each new Claude Code agent that a Manager started, unless you chose Interactive. Agents that you start in your own terminal or that continue a conversation you hand over always had them. If such a file holds a rule, like asking you before it publishes something, the agent didn't have that rule. Agents started before this update get it when they are started again.
