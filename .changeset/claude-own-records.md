---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code agent's file tools can no longer change the records Cotal keeps in the project's `.cotal` folder: how an agent was started, its saved conversation, the broker's files and credentials. Until now an agent that approves edits by itself could change them without asking. Agent files in `.cotal/agents` stay open to it. A running agent gets the rule with its next start. A program that the agent runs can still write there.
