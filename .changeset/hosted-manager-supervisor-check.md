---
"cotal-ai": patch
---

A Linux hosted Manager now accepts stop and lifecycle requests only from the background service process that the systemd user manager reports as running it. The unit is pinned to that service when it starts, checks both the service manager and the daemon's lifetime record for each request, forwards only the requests the daemon sends, and moves to a restarted service only after the previous process has ended. A unit that cannot be pinned still starts, answers status reads and stops through systemd.
