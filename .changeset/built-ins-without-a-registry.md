---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/workspace": patch
---

A computer that can't reach the npm registry can connect its first space. The connectors that come with Cotal are installed without the registry. Only the list of saved Claude chats needs one more package. Cotal says when it couldn't get that, and `cotal ext seed --repair` tries again.
