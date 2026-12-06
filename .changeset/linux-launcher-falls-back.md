---
"cotal-ai": patch
---

On Linux, the `cotal` command keeps working after the Cotal app is removed. The app's command now runs its own copy while the app is installed and falls back to the installation it replaced otherwise, and a command an earlier release already moved onto the app is converted the next time the app checks it.
