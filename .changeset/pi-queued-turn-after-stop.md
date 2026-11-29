---
"@cotal-ai/pi": patch
---

A pi seat now starts an owner's turn or command that was queued behind a turn the owner stopped. Before, the stopped turn ended without starting the next one, and the queued turn read `queued` with the seat idle until something else woke it.
