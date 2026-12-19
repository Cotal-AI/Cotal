---
"@cotal-ai/connector-jcode": patch
---

Serve a directed message that arrives while a Jcode seat is still starting up. The queue fallback
was armed only for ambient arrivals, so a DM reaching a seat whose native session was already busy
took the idle-drive branch, found the host not yet initialized, and then waited for an unrelated
later event: measured at 30 seconds and at 60 seconds against a 50 ms steer for a message arriving
after startup. Every automatic arrival now arms the level-triggered server, which returns at once
when nothing is owed.
