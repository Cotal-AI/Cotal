---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-core": patch
---

Claude Code: the Cotal tools start when the temp folder (`TMPDIR`) has a long path. The session's local sockets then go to a private folder in `/tmp`. Until now the tool server ended with "listen EINVAL: invalid argument".
