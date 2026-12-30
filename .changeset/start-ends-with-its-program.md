---
"@cotal-ai/manager": patch
---

When Claude Code ends by itself while a start still checks how the agent can be woken, the start fails at once and says that the program ended, with its last line where there is one. Until now it waited up to 35 seconds and advised to enable Claude Code modules.
