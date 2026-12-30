---
"cotal-ai": patch
---

`cotal daemon install` and `cotal daemon setup` now refuse on Linux and macOS when your terminal's `HOME` isn't the one that the background service starts with: your account's home on macOS, and that of the systemd user manager on Linux. On Linux they also refuse when only the systemd user environment sets `COTAL_HOME`. Before, they said the service was installed, and then every `cotal daemon status` failed. The message shows both folders and the line that puts your terminal right. If an earlier service was set up from such a terminal, it also shows how to remove that one first. `cotal daemon stop` there now asks before it stops the service, because it can't see which agents run.
