---
"@cotal-ai/cli": patch
---

A conversation whose first connection request a space does not accept can connect again. Before, one
request the space answered with HTTP 400, for example with a name longer than the space allows, stayed
saved and was sent again on every later connect, so that conversation could not connect under any
name or after a disconnect. The request is now removed, and the refusal says what it asked for.
