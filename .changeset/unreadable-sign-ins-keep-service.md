---
"cotal-ai": patch
---

The background service no longer ends when `idp-sessions.json` or `space-catalogs.json` cannot be read. It keeps running, says in `cotal daemon status` that the accounts saved on this computer could not be read, and goes on by itself once the file is readable again. In the desktop app, **Sign out on this computer only** works with a damaged `idp-sessions.json` again. A space list that cannot be read while Cotal Cloud refuses this computer no longer ends the service either.
