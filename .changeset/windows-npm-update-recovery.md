---
"@cotal-ai/workspace": patch
"@cotal-ai/seat": patch
"cotal-ai": patch
---

Windows npm updates can use a protected config folder on a service-owned drive and restore the previous version if connector reconciliation refuses. The retention check still rejects paths another ordinary account can write or replace, and the updater avoids loading the installed seat DLL when no background service needs it.
