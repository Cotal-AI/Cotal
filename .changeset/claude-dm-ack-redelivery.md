---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/pi": patch
---

Claude Code can recover a direct message when its acknowledgment fails. The inbox accepts the broker's redelivery, and the next hook labels the message as a possible repeat.
