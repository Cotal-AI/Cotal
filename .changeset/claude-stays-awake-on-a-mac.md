---
"@cotal-ai/manager": patch
"cotal-ai": patch
---

On macOS, `cotal sleep` leaves a running Claude Code agent running and says why: Cotal can't bring it back into its conversation there yet. Until now the agent went to sleep, and `cotal wake` refused. An agent that already sleeps keeps its name and conversation.
