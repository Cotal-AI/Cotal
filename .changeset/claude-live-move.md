---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/manager": patch
---

Upgrade running interactive Claude Code seats to a new connector version in place without restarting Claude Code or dropping the MCP connection.

Splits the interactive Claude Code seat process into a resident supervisor (`dist/mcp.cjs`) and a swappable worker (`dist/mcp-worker.cjs`) loaded from a verified private copy of the installed seeded version, preserves the authenticated `0600` control socket and `COTAL_CONTROL_KEY` across swaps, enforces strict permission-owner binding, retired hook-reply discard, and negotiated `claude/channel` capability equality, and triggers live connector upgrades for adopted Claude Code seats from the Manager.
