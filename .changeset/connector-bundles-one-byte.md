---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
---

A Claude Code or Codex seat's connector bundle is held as one-byte text again, which by the bundle's size (computed, not measured) is about 2.85 MB less memory per Claude Code seat. A pattern in connector-core that removes a leading ✗ from a failed sign-in message wrote that character into the Claude Code bundle (`mcp.cjs`) and the Codex personal bundle (`personal.js`), and one such character makes V8 hold the whole bundle as two-byte text. The pattern now spells the character as an escape and matches the same text.
