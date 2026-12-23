---
"@cotal-ai/core": minor
"@cotal-ai/delivery": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/web": minor
---

An agent can send a file to one other agent in a direct message. `cotal_artifact_send` takes a peer in `to` instead of a channel, `cotal_artifact_fetch` takes the `ref` the message shows, and `cotal_artifact_unshare` ends the share. The `artifacts` endpoint is at revision 4 with the commands `share` and `unshare`: a share opens the file for the recipient and the sender as they run now, for 14 days. **An agent whose credential was issued before the upgrade can receive such a file and cannot send one until its credential is issued again.** In `@cotal-ai/core`, `shareArtifact` and `unshareArtifact` are new, and `fetchArtifact` takes a channel or `{ ref }`.
