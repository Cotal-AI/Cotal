---
"@cotal-ai/manager": patch
---

An agent starts with fewer waits for the broker. The manager opens a connection of its own for the record of a started agent and for each step with its credential issuer. It no longer waits for these two to close, which took two extra round trips each time, and it no longer asks before a step with the issuer whether JetStream is there.
