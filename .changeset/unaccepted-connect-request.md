---
"@cotal-ai/cli": patch
---

A conversation can connect again after a space gives a JSON HTTP 400 answer to the initial send of a
new connection request, for example because its name is longer than the space allows. Before, the
request stayed saved and was sent again on every later connect, so that conversation could not
connect under any name or after a disconnect. The request is now removed, and the refusal says what
it asked for.
