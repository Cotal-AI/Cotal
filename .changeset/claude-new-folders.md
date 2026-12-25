---
"@cotal-ai/connector-claude-code": minor
"cotal-ai": minor
---

Claude Code agents without a terminal, which is how they run on Windows, now start in a folder you never opened in Claude Code yourself. Until Cotal can verify that you accepted the folder there, Claude uses only your own settings and leaves out what the folder brings: its `CLAUDE.md`, rules, skills, hooks, MCP servers and permission rules, also its `deny` and `ask` rules. The agent is told, and its settings show it. A folder in a repository you accepted, and a worktree of it, starts with everything.
