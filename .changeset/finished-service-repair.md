---
"cotal-ai": patch
---

On Linux, when the program of the background service was missing after `cotal update --self`, Cotal repaired the service and then waited for the wrong version. The repair stayed unfinished, and `cotal daemon start` and `cotal daemon uninstall` were refused from then on. The repair now ends, and one that was left unfinished is finished the next time you run `cotal daemon status`.
