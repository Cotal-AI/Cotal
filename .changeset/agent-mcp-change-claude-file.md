---
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/manager": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-codex": minor
"@cotal-ai/connector-hermes": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/pi": minor
---

Claude Code seats that Cotal launches can now keep MCP servers added from Cotal Cloud for their next
start. A saved server goes into a file in the seat's private folder, and Claude Code never reads it:
each launch checks the file, its folders and every entry again, consent included, and passes Claude
Code a private copy of the servers that still pass, before the operator's own configs. Each saved
server shows as its own row with whether it was passed and why not. Both seat modes offer saved changes
when the computer's user ran `cotal host mcp allow`; a structured seat also offers session changes. A
saved server may refer only to variables from the seat's approved `spawn.env` that Claude Code
receives, a write past 256 KiB or 256 entries is refused `full`, and a seat launched with exclusive MCP
gets no seat file. Saved servers are not offered on Windows.

Across connectors, a connector's native-controls lookups now change only when the lane admits the
page they came from, and a connector whose page commit is not synchronous loses that kind of native
control until the agent restarts.
