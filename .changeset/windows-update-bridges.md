---
"cotal-ai": patch
---

On Windows, the app's own update no longer stops on a dialog. Closing the app now also ends the background helpers it started. Setup waits for anything still running from Cotal before it replaces files. If Cotal is still closing after that wait, setup changes nothing and the app offers Try again. If a file still can't be replaced, setup stops instead of skipping it, and running the installer again finishes the update.
