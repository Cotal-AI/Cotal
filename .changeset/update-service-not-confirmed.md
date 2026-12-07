---
"cotal-ai": patch
---

The desktop app no longer calls a slow restart after an update a failure. When the new background service was started and never answered, it says Cotal is installed but the service has not answered, and offers Repair. Settings now says the same sentence instead of the update view's own message and setup's raw line, and no verdict is shown until one status read has completed, so a service that is already answering never flashes Repair needed.
