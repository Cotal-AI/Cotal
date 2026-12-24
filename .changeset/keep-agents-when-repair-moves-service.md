---
"cotal-ai": minor
---

On Linux, running agents keep running when Repair makes this copy of Cotal run the background service. If a space’s agent host was started by an older version that cannot keep its agents running through the move, or the service has its own systemd override, Repair still says which agents stop and asks first.
