---
"@cotal-ai/core": minor
"@cotal-ai/cli": minor
"@cotal-ai/workspace": minor
---

Full space backups now preserve display label history at the same cut as channel settings. Registry-only restores start with empty label history, and restored label stores are read-only. This release reads earlier backup formats; an older release cannot read a backup written by this one.
