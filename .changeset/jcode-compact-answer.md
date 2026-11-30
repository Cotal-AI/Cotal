---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-jcode": patch
---

A connector's `dispatch` may now resolve with `{ output }`, the text a command answered for its owner. The agent keeps it on `sent-item` before the command reads `started`, so an owner's client, such as the ACP bridge, can show it. It never goes on the event channel. Jcode's `compact` answers with the line Jcode gives when it schedules the compaction.
