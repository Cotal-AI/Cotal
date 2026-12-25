---
"cotal-ai": patch
---

macOS and Windows: when Cotal's folder was deleted but its background service stayed registered, setting up this computer works again. Cotal takes the old service over instead of refusing with "already registered", and `cotal daemon uninstall` removes it.

On Windows, installing or updating the app also goes on when either that record or the scheduled task is gone.
