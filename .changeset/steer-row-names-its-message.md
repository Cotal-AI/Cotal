---
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
---

A steer's row in `sent` now names the message its words show as. On a Claude Code seat, once the words are appended to the running turn, the row's `run.messageId` is the id the event transcript gives them, so a page can tie the row to that message without matching text or time. The field stays absent when the connector cannot name the id.
