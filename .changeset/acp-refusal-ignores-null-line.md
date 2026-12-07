---
"@cotal-ai/cli": patch
---

The agent that `cotal acp` offers when it cannot load its extension no longer stops answering when a client sends a line that is only `null`. It ignores that line and answers the next request.
