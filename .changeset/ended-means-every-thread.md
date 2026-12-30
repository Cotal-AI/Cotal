---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/seat": patch
"@cotal-ai/manager": patch
---

On Linux, an agent whose program goes on in another thread after its main thread has ended now counts as running. Until now Cotal took it for ended: its name became free, and a stop reported success while the program still worked.
