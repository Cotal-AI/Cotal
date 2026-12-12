---
"cotal-ai": patch
---

An update no longer stops at the target's pre-install check, or at a wait for the background service, because the computer slept or froze while it ran. The pre-install check's two-minute limit and the daemon client's waits to connect to the background service and for its reply now count only the time the command runs, as the release check and staging limits already do; each limit and its message are otherwise unchanged.

The daemon client's waits are shared, so the change reaches every command that talks to the background service: the update and its rollback and recovery, `cotal daemon` setup, status, start, stop, repair, install and uninstall, sign-in and sign-out, the space connect, register and service commands, hosted Manager requests, the desktop app's requests, and the status note other commands print. A one-second probe of whether the service still answers can take up to two seconds longer when the computer pauses during it; nothing else about those probes changes.
