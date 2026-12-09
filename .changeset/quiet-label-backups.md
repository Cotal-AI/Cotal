---
"@cotal-ai/core": minor
"@cotal-ai/cli": minor
"@cotal-ai/workspace": minor
---

Full space backups now preserve display label history at the same cut as channel settings. Restore seals the display label store in the broker and reports the snapshot cut when the backup recorded one. A registry-only restore or a full restore without a label snapshot starts with empty label history. This release reads earlier backup formats; an older release cannot read a backup written by this one. An interrupted restore from an earlier release is finished by plain `cotal up` on this version and ends with display label history starting empty, which loses nothing because an earlier release could not back up or restore a space that had labels. A maintenance journal that keeps a previous store only because it may hold display label history is written as journal version 2, so an earlier release refuses it instead of cleaning that store; running an earlier release on a journal this release wrote is not supported. When that restore's stopped target holds a display label stream that is not an empty one that `cotal up` accepts (sealed, or left unsealed and empty by a crash), `cotal backup recover <attempt> --yes` removes that one stream so that `cotal up` can create and seal it empty.
