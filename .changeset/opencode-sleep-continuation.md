---
"@cotal-ai/connector-opencode": patch
---

Managed OpenCode seats can sleep and wake on both 1.x and 2.x without rerunning the boot prompt. The connector checkpoints the session ID per lifecycle and requires that session to exist on a reopen. Before sleeping, it detaches the viewer, confirms the session is idle, and persists the checkpoint. A clean shutdown records `quit`.
