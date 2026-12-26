---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal update --self` with the desktop app no longer moves the app's own note of an update. If you ran the command in the same moment as you pressed "Restart to update", it could take away the note of the update that had just started, and then report that update as not confirmed.
