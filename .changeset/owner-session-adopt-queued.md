---
"@cotal-ai/owner-session": patch
---

A reloaded owner session can cancel a turn or command that is still queued.

The session takes on each queued item the read-back list shows and it does not hold, pinned to the process that answered that list, and sends its cancel there. It refuses the cancel without a call once presence shows another process. It never takes on a taken or started item and never sends anything again.
