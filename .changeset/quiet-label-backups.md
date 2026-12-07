---
"@cotal-ai/core": minor
"@cotal-ai/cli": minor
"@cotal-ai/workspace": minor
---

Full space backups now preserve display label history at the same cut as channel settings. Restore seals the display label store in the broker and reports the snapshot cut when the backup recorded one. A registry-only restore or a full restore without a label snapshot starts with empty label history. This release reads earlier backup formats; an older release cannot read a backup written by this one. A restore that an earlier release left interrupted before its listener started is refused by bare `up` until that release finishes it.
