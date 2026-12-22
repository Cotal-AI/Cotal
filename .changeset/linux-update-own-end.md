---
"cotal-ai": patch
---

On Linux, an update that stops before it installs anything now says so instead of saying it may have changed the installed version. The system updater records its own end when its wait for the updater's lock runs out, when it is stopped, or when a step fails before the install stage, and the app and `cotal update` report "The update didn't start: the updater's lock stayed held." or "The update stopped before installing. It didn't change the installed Cotal." (exit 5), or for a check "Cotal couldn't check for updates.". A run that never recorded its end is still reported as unconfirmed.
