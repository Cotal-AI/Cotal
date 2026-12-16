---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

A seat whose working folder is not a git repository is checkpointed as having no repository, and a restore leaves that folder where it is; a missing or unreadable folder, or a git entry git cannot open, is refused with a sentence that says what to fix.
