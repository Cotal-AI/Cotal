---
"@cotal-ai/connector-core": minor
---

An agent can send a peer a direct message that answers none of the peer's messages: `cotal_dm` takes `newConversation: true`. Without it, a DM to a peer whose waiting messages belong to several conversations is refused, and the refusal now names this way out beside `replyTo`. The waiting messages keep waiting.
