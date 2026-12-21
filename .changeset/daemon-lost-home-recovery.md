---
"cotal-ai": patch
---

On Linux, `cotal daemon install` can again restore the background service's record after its daemon folder was deleted while the service kept running, as `cotal daemon install --dry-run` already said it would. A daemon folder that still holds its state but has lost the service's copy of Node is still refused.
