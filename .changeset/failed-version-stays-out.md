---
"cotal-ai": patch
---

After a new version didn't start and Cotal went back to the one before, the automatic update could install the same version again a day after you ran `cotal update`. It now leaves that version out until there is a newer one, as `cotal daemon status` says.
