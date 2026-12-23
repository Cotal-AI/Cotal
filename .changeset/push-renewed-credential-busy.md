---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

A manager on a slow link now switches its busy connections to a renewed credential. Before, a connection that always had a request in flight never took the new credential, logged a line about it every 6 seconds, and was closed by the broker when the old one expired. The manager now holds new requests briefly after a busy try, lets those in flight finish, and then reconnects. A held request keeps its own timeout, and fails unsent if that runs out first. Tries that fail in a row for the same reason log it once, with the connection's duty and, when it is busy, how many requests were in flight. The sweep of elapsed turns also runs one pass at a time, so passes no longer pile up on a slow link.
