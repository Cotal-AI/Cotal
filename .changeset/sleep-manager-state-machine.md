---
"@cotal-ai/manager": patch
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

Manager embeddings can put idle Pi seats to sleep and wake them under the same lifecycle. Sleeping seats keep their name and queued messages across Manager restarts without occupying a live seat slot. User-auth sleep checks the retained root expiry before it touches the seat.
