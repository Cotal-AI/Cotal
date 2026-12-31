---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
---

An agent whose first sign-in is refused no longer asks again every three seconds without end. It keeps that pace for 15 seconds, then
slows down as a running agent does: at most ten seconds apart for five minutes, then up to a minute. It also keeps a wait that the
sign-in service names. A manual reconnect that succeeds between two tries now completes the start, so the agent receives workflow turns
and answers on its own endpoint. Before, it was connected without them.
