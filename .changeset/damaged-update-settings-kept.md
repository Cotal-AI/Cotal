---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---
When `update-settings.json` is damaged, Cotal keeps each choice it can still read and treats a choice it cannot read as off until it is set again. Setting a choice copies the damaged file aside first. A file from a newer Cotal is not changed.
