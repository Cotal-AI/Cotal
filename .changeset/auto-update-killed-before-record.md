---
"cotal-ai": patch
---

Under systemd, an automatic update whose updater is ended by a signal or by a kill for lack of memory, with nothing recorded by the updater, is not counted as a failed attempt and is tried again after an hour.
