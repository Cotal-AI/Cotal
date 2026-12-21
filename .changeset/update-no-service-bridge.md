---
"cotal-ai": patch
---

On Linux, when the desktop app reads the background service's status and no service is running, the reply now says no service is set up, but only when there is no service record, no service unit file, no unit by that name known to the user's service manager, and no service repair or recovery under way. It checks these before and after asking the service manager, and takes no lock while it reads.
