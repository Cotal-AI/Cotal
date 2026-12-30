---
"@cotal-ai/cli": patch
---

After `cotal update` moved a stack's manager to the new version, that manager can start agents again. The update gave the manager and the delivery service its own temporary folder and deleted the folder at the end, so every `cotal spawn` after it failed with `ENOENT ... /tmp/cotal-update-...` until `cotal down` and `cotal up`. Both now get the temporary folder you had when you ran the update. If a stack already has this fault, updating to this version repairs it.
