---
"cotal-ai": patch
---

On Linux, `cotal daemon install` can restore the background service's record after its daemon folder was deleted or emptied while the service kept running, and `cotal daemon install --dry-run` reports that it would. An emptied folder used to be refused. A daemon folder counts as lost when it is absent or empty, or holds only an entry at its repair lock's path that the lock would take over; anything else is refused, by both. A daemon folder this account can't list used to be set to 0700 and kept; it is now refused by both and left as it is, with the command to fix it.
