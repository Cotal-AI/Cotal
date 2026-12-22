---
"cotal-ai": patch
---

On Linux, `cotal daemon install` can restore the background service's record after its daemon folder was deleted or emptied while the service kept running, and `cotal daemon install --dry-run` reports that it would. An emptied folder used to be refused. A daemon folder counts as lost when it is absent or empty, or holds only an entry at its repair lock's path that the lock would take over; anything else is refused, by both. The real install used to set a daemon folder this account can't list to 0700 and go on, except at mode 000 or with an unfinished service change, where the two commands refused it with different errors. Now both refuse it with the same error, leave it as it is, and give the command to fix it.
