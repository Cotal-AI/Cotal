---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

The background service no longer ends when `idp-sessions.json` or `space-catalogs.json` can't be read while it runs. Each account keeps the state it last had, and `cotal daemon status` and `cotal daemon repair` name the file. A service started with a damaged file shows the account as `unavailable` instead of refusing its status. "Sign out on this computer" works again with a damaged sign-in file, as long as the account can still be read from it and `space-catalogs.json` is readable.
