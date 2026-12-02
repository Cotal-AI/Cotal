---
"@cotal-ai/connector-codex": patch
---

Managed Codex seats can pause while idle and reopen the same conversation after a relaunch. The connector resumes the saved thread after an app-server crash, even during startup, and refuses continuation if Codex cannot reopen it. For sleep, it waits for the attached terminal to exit and verifies the thread is idle before pausing.
