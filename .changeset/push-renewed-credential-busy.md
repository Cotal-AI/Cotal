---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

A manager on a slow link now switches its busy connections to a renewed credential. Before, a connection that always had a request in flight never took the new credential, logged a line about it every 6 seconds, and was closed by the broker when the old one expired. The manager now holds new requests briefly after a busy try, lets those in flight finish, and reconnects without losing any. It logs the wait once, with the connection's duty and how many requests were in flight. The sweep of elapsed turns also runs one pass at a time, so passes no longer pile up on a slow link.
