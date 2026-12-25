---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
---

`cotal doctor auth` and `cotal manager seats` no longer fail when the Manager record of another space on this computer is damaged. That space is listed as unknown and the rest of the report is printed. Neither command moves a Manager record from its older place any more.
