---
"@cotal-ai/connector-codex": minor
---

A managed Codex agent signs in from its native controls to an HTTP MCP server that Codex reports not signed in, as `codex mcp login` does. The agent keeps the token in its own Codex home for one lifecycle, never in the keyring that other Codex homes of the same user read: sign in again after a respawn. The owner gets Codex's sign-in link, valid for 300 seconds, and the action reads applied once Codex reports the sign-in complete.
