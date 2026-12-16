---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/owner-session": minor
---

Send an already queued turn now without sending its words or images again. Agent endpoint revision 14 accepts a queued turn id, preserves that id and prioritizes the turn before stopping the running turn. The owner session exposes `turnNow(id, key)`, and existing text calls keep their original contract pin.
