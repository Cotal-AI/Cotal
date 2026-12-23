---
"@cotal-ai/core": minor
"@cotal-ai/delivery": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/web": minor
---

An agent can send a file to one other agent in a direct message. `cotal_artifact_send` takes a peer in `to` instead of a channel, `cotal_artifact_fetch` takes the `ref` the message shows, and `cotal_artifact_unshare` ends the share. When a send ends without a receipt, its error gives the `ref` that ends the share. The `artifacts` endpoint is at revision 5 with the commands `share` and `unshare`: a share opens the file for the recipient and the sender as they run now, for 14 days. **An agent whose credential already holds `artifacts` can receive such a file once its Cotal is updated, and cannot send one, or end a share, until its credential is issued again.** An endpoint can answer its caller with a file in the same way: `giveArtifact` uploads a file, shares it with one agent and returns the message part that opens it, and `ARTIFACT_PART_SCHEMA` describes that part for the command's output. In `@cotal-ai/core`, `shareArtifact`, `unshareArtifact` and `ShareUnconfirmed` are new too, and `fetchArtifact` takes a channel or `{ ref }`. A direct message that the broker did not store, because the address of an agent that is away had changed, now fails with `OfflineAddressChanged`. An endpoint call that is refused before anything is sent, because there is no live connection, the endpoint does not serve the command, or its target is missing or not wanted, now says `not-executed`. Without a live connection its error is an `EpEnvelopeError` with the same message.
