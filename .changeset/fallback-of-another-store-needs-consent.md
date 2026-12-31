---
"@cotal-ai/cli": minor
"@cotal-ai/workspace": minor
---

A full restore of a backup made from another mesh no longer lets `cotal backup cleanup-fallback` delete the replaced store without asking. The restore compared only two dates, so a newer backup of an independent mesh with the same space name counted as complete, and the cleanup removed the only copy of this mesh's messages and workflow runs with exit 0. The restore now compares which store the backup was made from. When it can't show that the replaced store held nothing more, the receipt warns with `HISTORY_NOT_RESTORED`, the cleanup preview names the store, and the cleanup refuses with exit 1 until `--discard-history` is given. A restore of a store's own backup works as before. A restore completed by an earlier release did not record this, so its cleanup still does not ask.
