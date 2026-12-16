---
"@cotal-ai/auth": minor
---

A Manager-started agent can now add, set and remove one channel's display labels with its own credential under an existing `tags` grant, when every start in its chain is an issued spawn that traces back to a person's own signed-in session and each link holds `tags` and covers that channel. This widens who may edit under a grant that already exists: until now only a person's own signed-in session could.

Started agents still cannot list display labels, and connected chats still cannot use these commands. Every other agent gets the same refusal as before.
