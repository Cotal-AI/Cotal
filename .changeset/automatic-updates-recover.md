---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

Automatic updates no longer stall silently. A manual `cotal update --self` that finds the release current now ends a pause from an earlier "cannot update itself from this account" refusal. A daemon whose first update record could not be saved resumes once the disk accepts writes. A snapshot copy that fails is removed instead of being left behind.
