---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/manager": minor
"@cotal-ai/cli": minor
"@cotal-ai/connector-claude-code": minor
"cotal-ai": minor
---

Claude Code agents without a terminal, which is how they run on Windows, can now start with Full access. Allow it once on each computer with `cotal host full-access allow`: it shows Claude Code's whole warning and what your answer covers, and takes a yes that you type. Until you decide, agents and workflow runs of that computer can start such agents, and a start by a person is refused with that command. `cotal host full-access never` refuses everybody, and `reset` goes back.

Such an agent doesn't start in a folder whose own Claude Code settings limit what an agent may do, unless you accepted that folder in Claude Code.

When the Manager refuses `cotal down --preserve-state` before it stopped any agent, the space goes back to work at once.
