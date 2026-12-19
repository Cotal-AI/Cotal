---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/connector-codex": patch
"@cotal-ai/owner-session": patch
---

The owner can add, enable, disable and remove an MCP server of any kind on a Claude Code or OpenCode
agent from Cotal Cloud. The `agent` endpoint is revision 17 with three new commands: `mcp-templates`
says what the runtime offers, `mcp-change` makes one change, and `mcp-change-state` reads it. They
are served only over an authenticated connection that uses TLS or stays on loopback. Every `mcp-change` refusal carries one fixed
detail and never echoes the request. A create or enable is refused when Cotal's records show more
than one owner on the computer account. Claude Code seats save servers in their user-scope config for
the next start, and a structured seat also adds them to the running session. OpenCode seats add them
to the running session. OpenCode MCP rows no longer show the server's own title, and the Codex
connector no longer logs the app-server's raw output. A sign-in link now appears only in the
reply that hands it over, and the OpenCode launcher keeps the server's own output in its private
boot log instead of copying it to the terminal.
