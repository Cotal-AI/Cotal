---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/connector-codex": patch
"@cotal-ai/auth": patch
"@cotal-ai/manager": patch
---

The owner can add, enable, disable and remove an MCP server on a Claude Code or OpenCode agent from
Cotal Cloud, for the running session. The `agent` endpoint is revision 17 with three new commands:
`mcp-templates` says what the runtime offers, `mcp-change` makes one change, and `mcp-change-state`
reads it. They are served only over an authenticated connection that uses TLS or stays on loopback,
and a caller sends a definition only over such a connection of its own. Every `mcp-change` refusal
carries one fixed detail and never echoes the request. A create or enable is refused unless exactly
one account is signed in to Cotal on the computer account and it owns the agent's space; the Manager
now tells each seat where the daemon keeps its sign-ins. A structured Claude Code seat changes only the
servers Cotal added and reports what Claude Code said. OpenCode changes are bound to the seat's
location and report the server's connection state. OpenCode MCP rows no longer show the server's own
title, the Codex connector no longer logs the app-server's raw output, and the OpenCode launcher keeps
the server's own output in its private boot log instead of copying it to the terminal.
