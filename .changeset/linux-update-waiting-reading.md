---
"cotal-ai": patch
---

On Linux, `cotal update` no longer says an update may have changed the installed version when an update that answered its own start request never got past the system updater's lock. It now says the update didn't start, with exit 5. An update that answered its own start request and stopped before it installed anything now says so, with exit 5.
