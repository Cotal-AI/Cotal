---
"@cotal-ai/connector-opencode": patch
---

A forked OpenCode 2.x seat now publishes a start and an end for each of its turns. OpenCode's fork hook writes a notice message under a fixed id that sorts above every later message id, which left every later record of the session behind the connector's read position. The 2.x message source no longer treats a `synthetic` message as a position, and reads the copied messages of a fork in the order they were written, so a fork of a session with ten or more messages replays them in order.
