---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
---

On Windows, the Cotal app can update while a Claude Code, Claude Desktop or Codex chat is connected. Before, an open chat stopped every update until you closed it. Chats you connected earlier still have to be closed for the first update. After it, the next `cotal` command or agent start moves them over, and new chats stay open from then on. If Cotal can't move your chats over, it tells you why.
