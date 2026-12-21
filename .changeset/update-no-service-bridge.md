---
"cotal-ai": patch
---

On Linux, when the desktop app reads the background service's status and no service is running, the reply now says no service is set up, but only when there is no service record, no service unit file and no unit by that name known to the user's service manager, and no service change holds its lock or has left an unfinished record. It takes no lock, and it checks the service's locks and files after asking the service manager, so nothing set up, or being set up, before those checks is reported missing.
