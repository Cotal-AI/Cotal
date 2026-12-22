---
"cotal-ai": patch
---

On Linux, Cotal refuses to recover a missing background service record when the daemon folder is a symbolic link. Uninstall leaves the link and background service untouched.
