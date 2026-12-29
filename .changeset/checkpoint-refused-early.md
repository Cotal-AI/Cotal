---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

Refuse two kinds of damaged input before `cotal up` restores a preserved agent's folder. A seat checkpoint whose `profile` has no valid digest is refused by name, where it ended in an internal error or went unnoticed. An agent file that was replaced by a link after `cotal down --preserve-state` is refused before the folder is restored; the manager refused it only afterwards.
