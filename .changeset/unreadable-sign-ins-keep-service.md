---
"cotal-ai": patch
---

The background service no longer ends when it checks your accounts while `idp-sessions.json` or `space-catalogs.json` cannot be read. It reads the files again every few seconds and goes on once they are readable. Until then `cotal daemon status` names the file. In Cotal Desktop, a confirmed **Sign out on this computer only** goes through with a damaged `idp-sessions.json`. A list of spaces that cannot be read while Cotal Cloud refuses this computer no longer ends the service either.
