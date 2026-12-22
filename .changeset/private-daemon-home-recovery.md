---
"cotal-ai": patch
---

On Linux, Cotal refuses to recover a missing background service record when the daemon folder is a symbolic link. If the folder is already a link when uninstall starts, uninstall changes nothing, neither the service nor the folder that link points to.
