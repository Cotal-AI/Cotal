---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
---

`cotal doctor auth` and `cotal manager seats` no longer fail when the Manager record of another space on this computer is damaged. That space is listed as unknown, with its folder, and the rest of the report is printed. Both commands now ask only the Manager the folder records, so another Manager that serves the same space is not reported in its place. Looking for the Managers no longer moves a record from its older place or removes a registration.
