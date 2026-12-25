---
"@cotal-ai/cli": patch
---

`cotal completion` and `cotal update` no longer report the PowerShell profile as unreadable when PowerShell takes longer than three seconds to start. They now wait up to 15 seconds for it.
