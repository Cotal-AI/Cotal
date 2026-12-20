---
"@cotal-ai/connector-claude-code": minor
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
