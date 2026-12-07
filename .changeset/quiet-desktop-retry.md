---
"cotal-ai": patch
---

On Windows, an automatic update that failed because the background service answered too slowly was not tried again until the next update check, up to an hour later. Cotal now tries again after about ten minutes, and the message says so.
