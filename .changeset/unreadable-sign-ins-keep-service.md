---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

The background service no longer ends when `idp-sessions.json`, `space-catalogs.json` or the list of your spaces can't be read while it runs. It tries again every few seconds and goes on by itself. Meanwhile `cotal daemon status` is refused with the name of the file. On a computer with no space to list, the status answers and names the file, so `cotal daemon repair` and signing out on this computer only work there again.
