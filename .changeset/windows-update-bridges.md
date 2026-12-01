---
"cotal-ai": patch
---

On Windows, the app's own update no longer stops on a dialog. Closing the app now ends the background helpers it started, and setup closes any Cotal window reopened during the update before it replaces files. If a Cotal command is still running from the installation, setup changes nothing and the app asks you to close it, then Try again. If a file still can't be replaced after a few retries, setup stops instead of skipping it, the app opens on its own, and it finishes the update by itself once, or with Install again. A Cotal window opened while setup is still running now says the update is in progress, instead of offering the installer.
