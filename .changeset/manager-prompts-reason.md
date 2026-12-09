---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/manager": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-jcode": minor
---

The Manager now says why an agent application cannot send its tool permission requests, so a client can show the reason where it would offer the choice of how the agent asks. Manager revision 64 adds `promptsReason` to every `status.connectors` row whose `prompts` is false. A connector declares it as `prompts: { reason }`, and Jcode and Claude Code on Windows do. A connector that gives no reason gets `<agent> seats serve no tool permission prompts`, with its own name. The closed status schema of revision 63 rejects the field, so update Managers and their callers together.
