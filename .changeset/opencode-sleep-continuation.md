---
"@cotal-ai/connector-opencode": patch
---

The OpenCode connector can pause and resume delivery and reopen a recorded session on both 1.x and 2.x. Reopening or continuing the session does not rerun the boot prompt. Before pausing delivery, the connector detaches the viewer, confirms the session is idle, and saves the checkpoint. Stopping and restarting the process require a manager with sleep and wake support. A clean shutdown records `quit`.
