---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
---

Interactive managed Claude Code agents now wake from idle messages when Channels are unavailable. The connector uses one command-module or Channel wake per delivery, and a reported input-screen start fails with a specific remedy when neither path is available. Structured headless seats keep using their own incoming-message prompt path.
