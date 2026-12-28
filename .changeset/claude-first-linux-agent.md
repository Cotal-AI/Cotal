---
"cotal-ai": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/cli": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/workspace": patch
---

New Claude Code agents can run without a terminal on Linux while Claude Code's first setup is unfinished.

Cotal tells you why the agent has no terminal. Finish Claude Code's setup in a terminal to start new agents with one. In a folder you haven't accepted in Claude Code, such an agent works without the folder's own settings, hooks and MCP servers. If those have deny or ask rules, sandbox settings or a hook that decides about tools, Cotal doesn't start the agent until you accept the folder there.

Full access without a terminal now also waits for that when the folder has any hook or sandbox settings.
