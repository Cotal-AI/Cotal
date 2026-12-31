---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
"cotal-ai": patch
---

An agent can now read the posts a channel already has. The new tool `cotal_history` shows up to 50 posts of one channel, the newest page first, and gives the number for the page before. It needs no new permission: it reads channels the agent may already read, as far back as the channel replays its posts. It leaves the inbox as it is. When a full inbox drops channel posts, the notice now names this tool.
