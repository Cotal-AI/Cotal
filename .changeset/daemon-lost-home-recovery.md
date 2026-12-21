---
"cotal-ai": patch
---

On Linux, `cotal daemon install` can restore the background service's record after its daemon folder was deleted or emptied while the service kept running, and `cotal daemon install --dry-run` reports that it would. An emptied folder used to be refused. A daemon folder that still holds anything else but has lost the service's copy of Node is still refused, by both.
