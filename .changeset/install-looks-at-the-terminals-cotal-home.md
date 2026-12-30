---
"cotal-ai": patch
---

On macOS `cotal daemon install` and `cotal daemon setup` now refuse when `COTAL_HOME` is set only in your terminal, as they do on Linux and Windows. The background service doesn't get that setting and uses `~/.cotal`. Before, install said the service was installed, and then `cotal daemon status` and `cotal daemon uninstall` failed in the same terminal. The message shows both folders and tells you to run `unset COTAL_HOME`.
