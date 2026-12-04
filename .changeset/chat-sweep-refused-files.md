---
"@cotal-ai/auth": patch
---

The auth service keeps sweeping expired chat sessions when it finds an unreadable or invalid session file. It logs the refused file and continues with the remaining sessions.
