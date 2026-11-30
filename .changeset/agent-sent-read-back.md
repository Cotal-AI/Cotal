---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/auth": patch
---

An owner can read back what it sent an agent. The `agent` endpoint advances to revision 8 with `sent`, which lists every turn and command the agent accepted and still keeps (at most 128, in one reply), and `sent-item`, which returns one item's state, words and answer, cut to fit when needed. A reload, a second device or a resumed session now shows the owner's own words even when the harness never wrote them to its transcript. Presence shows `agentEndpoint.sent` and a `sent: { waiting, seq }` counter. On a mesh that does not authenticate its owner the agent keeps no copy and both commands answer `unimplemented`.

The command queue now takes one command at a time, so a connector can no longer send a second command to its harness while the first one's take is still running.

The auth callout now refuses with a signed denial a sign-in response larger than the cluster's message size limit. Before, the broker dropped it and the client waited out its connect timeout.
