---
"@cotal-ai/connector-claude-code": patch
---

Claude Code on Windows now shows a restart reminder when a Cotal update leaves the current conversation running an older plugin. The hook uses the process creation time to distinguish reused process IDs.
