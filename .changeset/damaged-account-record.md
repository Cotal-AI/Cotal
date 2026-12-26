---
"@cotal-ai/auth": patch
---

When a signed-in account's saved record in `space-catalogs.json` has lost its address, issuer or subject, a refresh that fails on it now names the account, the damaged file and the way out, which is to sign in again. For a file outside your own Cotal folder, the message says to sign in with `COTAL_HOME` set to that folder. Before, `cotal sync` could report "space catalog for undefined failed".
