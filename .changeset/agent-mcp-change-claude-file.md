---
"@cotal-ai/connector-claude-code": minor
---

Claude Code seats that Cotal launches can now keep MCP servers added from Cotal Cloud across restarts.
A saved server goes into a file the seat alone owns, in its private folder, which the launch passes
with `--mcp-config`, so the person's own Claude config is never changed. Both seat modes offer saved
changes; a structured seat also offers session changes. A saved server may refer only to variables
from the seat's approved `spawn.env`, and a write is refused when the file changed since it was read. A
seat launched with exclusive MCP gets no seat file and offers no saved changes.
