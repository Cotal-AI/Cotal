---
"cotal-ai": patch
---

On Windows, the app's own update no longer stops on a dialog. Closing the app now also ends the background helpers it started, and setup waits for anything still running from Cotal before it replaces files. If something setup didn't start is still running from Cotal at that point, setup changes nothing and the app offers Try again. If a file still can't be replaced after a few retries, setup stops instead of skipping it. The app is replaced last, so it can offer Install again to finish the update.
