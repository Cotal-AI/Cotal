---
"cotal-ai": minor
---

On Windows, Cotal goes back to the earlier version by itself when the background service of an update doesn't start, as it does on Linux and macOS. After three failed starts in a row, about four minutes, the version before runs again. `cotal daemon status` says so, and automatic updates wait for a newer version. It works for updates that put the new version beside the running one. An update by hand whose new service doesn't start now finishes its way back too: it says that the earlier version is restored, and automatic updates stay on.
