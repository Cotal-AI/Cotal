---
"cotal-ai": minor
"@cotal-ai/cli": minor
---

The Linux app's system updater no longer installs again while it cannot confirm whether its last install finished: it pauses until an administrator installs the update. The plain install and the scheduled run refuse `unresolved` and change nothing, and a check still reports a newer version. The administrator install continues only while no earlier run is active and the install lock is free, and a hold or a pin still stops it; its verified install ends the pause. On RPM, when the installed version is already the newest, the administrator install can't reinstall it, so the update stays paused until a newer version is published. A version that changed, or cannot be read, just before the install now ends the run as failed instead of leaving it running. `cotal update` reads an install as proven only through the updater's last-installed record, as the app does, and its unconfirmed sentence says the install may have changed the installed Cotal. The app says the updates are paused and offers Install as administrator.
