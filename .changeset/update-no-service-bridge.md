---
"cotal-ai": patch
---

On Linux, when the desktop app reads the background service's status and no service is running, the reply now says no service is set up, but only when there is no service record, no service unit file and no unit by that name known to the user's service manager, and no service change holds its lock or has left an unfinished record. It takes no lock. It asks the service manager and then checks the service's locks and files, twice, so a service that Cotal sets up, or is setting up, before the last of those checks is not reported missing. A unit that only the service manager knows, added outside Cotal after the last question to it, is not seen.
