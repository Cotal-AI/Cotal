---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal update --self` now updates the Cotal desktop app on macOS and Windows instead of refusing. It starts the same update as the app's Update button, with or without the app window open, and two callers at once join one update. It prints each step and reports success only once the background service runs the new version, and an update that stops early or is not confirmed exits with 3. On Windows it reports that the installer took over, and the next run reports the result setup recorded. On Linux the app packages have no updater, so the command refuses and names the package manager.
