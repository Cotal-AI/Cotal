---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/connector-codex": patch
"@cotal-ai/manager": patch
"@cotal-ai/workspace": minor
"@cotal-ai/cli": minor
---

The owner can add and remove MCP servers on a structured Claude Code agent, and add, enable, disable
and remove them on a managed OpenCode agent, from Cotal Cloud, for the running session, on a computer
whose user allowed it with `cotal host mcp allow`. The `agent` endpoint is revision 17 with three new
commands: `mcp-templates` says what the runtime offers, `mcp-change` makes one change, and
`mcp-change-state` reads it. Claude Code takes stdio, HTTP and SSE servers; OpenCode takes stdio and
streamable HTTP. The consent is off by default, the Manager pins it into each agent at launch, and
`mcp-templates` reports it as `consent`. Each hop to the broker must be protected on the live
connection, where the transport's own TLS or `wss` socket counts, an `http` server must be on the same
computer, and every `mcp-change` refusal carries one fixed detail. On OpenCode the existing MCP actions
now wait for OpenCode to answer instead of timing out. OpenCode MCP rows no longer show
the server's own title, the Codex connector no longer logs the app-server's raw output, and the
OpenCode launcher keeps the server's startup output in its private boot log.
