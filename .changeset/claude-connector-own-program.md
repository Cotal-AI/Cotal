---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/cli": patch
---

Installing or updating the Claude connector no longer downloads a second copy of the Claude Code program, about 400 MB. The connector only reads saved sessions with the Agent SDK that brings it, and still starts the `claude` on your `PATH`.
