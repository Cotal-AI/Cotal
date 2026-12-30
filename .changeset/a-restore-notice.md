---
"cotal-ai": patch
---

Known issue: restoring a backup of a space that was started more than once can end "degraded". If a restored space comes up degraded, run `cotal up` again from the same folder. Before that, make sure that the space no longer runs from its old folder or on its old computer. The repair follows in a later version.
