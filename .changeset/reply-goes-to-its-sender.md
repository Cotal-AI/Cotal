---
"@cotal-ai/connector-core": patch
---

A `cotal_dm` to a name was refused as ambiguous once a peer had reconnected under a new instance ID, because its earlier sessions still counted. A DM whose `replyTo` names a message from a peer with that name now goes to that message's sender. A DM with `newConversation: true` goes to the peer on the roster. Any other DM to a shared name is still refused. When one peer with that name is on the roster, the refusal now says which one it is, lists the others newest first, and names both options. A DM to a blank name or to the session's own instance ID is now always refused, also where another peer has that as its display name.
