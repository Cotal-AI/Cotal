---
"cotal-ai": patch
---

The background service no longer ends when `idp-sessions.json`, `space-catalogs.json` or the list of your spaces can't be read while it runs. A damaged file signs nobody out. On a computer with no space to list, `cotal daemon status` answers and names the file that keeps your saved accounts from being read, and `cotal daemon repair` says that it couldn't check them.
