---
"@cotal-ai/connector-hermes": patch
---

A busy Hermes agent no longer loses messages. When several of them waited behind a turn, Hermes overwrote one after every fourth turn, and it dropped everything after the 32nd waiting message of one peer or channel. Cotal had already counted them as delivered. Now each one gets its turn, in order, and what Hermes has no room for stays in the agent's Cotal inbox until it has.
