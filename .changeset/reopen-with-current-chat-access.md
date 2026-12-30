---
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
---

A reopened chat keeps its approval and uses its current access after an edit.
The connector keeps the same identity and inbox.
The connect result shows the access the space reported when the chat was reopened.
This applies to reopening a chat. It does not update access inside an already connected session.
