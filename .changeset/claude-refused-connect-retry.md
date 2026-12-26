---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code conversation can connect again after `cotal_connect` failed late. When the last steps of a connection failed after it had joined the space, for example because the temp folder's path was too long for the permission socket, the conversation was told so. Every further `cotal_connect` in it then answered "this native conversation already has a connection", although it had none to disconnect. The failed connection is now forgotten, so the next call tries again.
