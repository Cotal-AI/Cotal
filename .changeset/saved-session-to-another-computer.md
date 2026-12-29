---
"cotal-ai": minor
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
"@cotal-ai/delivery": minor
"@cotal-ai/manager": minor
"@cotal-ai/connector-claude-code": minor
---

A saved Claude Code chat can move to another of your computers. Your Manager there receives a copy through the space's file service, checks its size and SHA-256, and starts a fork of it with the permissions and the folder you pick there. The chat on the first computer stays as it is. The Manager gains `chat-receive` and `chat-send`, which only the person the Manager runs for can use. Both computers need this version and run Linux, and the person needs the file permission in the space. A transfer that is cut leaves no chat to start, and the file service removes its file soon after the transfer has ended.
