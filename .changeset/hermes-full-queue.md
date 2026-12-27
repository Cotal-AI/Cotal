---
"@cotal-ai/connector-hermes": patch
---

A busy Hermes agent keeps every message. When several of them waited behind a turn, Hermes overwrote one after every fourth turn, and it dropped everything after the 32nd waiting message of one peer or channel, although Cotal had already counted them as delivered. Now Hermes gets one waiting message at a time for each peer or channel. The later ones stay in the agent's Cotal inbox until their turn, in order, and a gateway that stops does not take them with it.
