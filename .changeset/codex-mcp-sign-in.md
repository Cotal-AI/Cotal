---
"@cotal-ai/connector-codex": minor
---

A managed Codex agent launched with `--opt mcp_oauth_credentials_store=file` signs in from its native controls to an HTTP MCP server that Codex reports not signed in, as `codex mcp login` does. The token stays in the agent's own Codex home; with Codex's default keyring store, which other Codex homes of the same user read, sign-in is not offered. The owner gets Codex's sign-in link, valid for 300 seconds, and the action reads applied once Codex reports the sign-in complete.
