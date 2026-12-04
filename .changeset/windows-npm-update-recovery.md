---
"@cotal-ai/workspace": patch
"@cotal-ai/seat": patch
"cotal-ai": patch
---

Windows npm updates can restore the previous version when connector reconciliation refuses. The updater avoids loading the installed seat DLL when no background service needs it. Connector retention still requires a private config folder, and the shared Windows path check rejects Network Service-owned drive roots for both retention and CLI extension staging.
