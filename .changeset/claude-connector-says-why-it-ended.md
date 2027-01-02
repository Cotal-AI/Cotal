---
"@cotal-ai/connector-claude-code": patch
---

When the Cotal server of a managed Claude Code agent ends, it keeps the reason in the agent's private folder, and the next server of that agent names it as it starts. Until now the reason went to stderr, which Claude Code records only while a server starts, so nobody could say afterwards why the agent had left the mesh. A server that was killed from outside is named as such. No error text is kept.
