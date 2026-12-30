---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

An agent whose channel access is checked live can use channel tags. Its sign-in names no channel, so the Auth service refused `cotal_tags` on every one. The service now asks the same live decision that serves the agent's channel reads: a grant opens the tags of a channel on the same connection, and the end of the grant closes them. On a host with the dedicated Manager or file entry, an agent that signed in before this update is refused until it signs in again.
