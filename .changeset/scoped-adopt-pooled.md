---
"@cotal-ai/manager": minor
---

A hosted Manager now adopts only seats assigned to its own space and instance, and a pooled Manager never puts a seat under a local custodian. Adopting a seat whose record names another space or Manager instance is refused before the Manager connects to it. A pooled Manager keeps the in-process `pty` runtime even when it runs inside a systemd user service.
