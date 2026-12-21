---
"cotal-ai": patch
---

On Linux, when `cotal update` starts an update and the run that answers that start never gets past the system updater's lock, it no longer says the update may have changed the installed version. It now says the update didn't start, with exit 5. When that run stops before it installs anything, it now says so, with exit 5.
