---
"@cotal-ai/owner-session": patch
"@cotal-ai/workspace": patch
"@cotal-ai/acp": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---

A web page or terminal client can now read an agent's session the way the ACP bridge does, from the new public package `@cotal-ai/owner-session`: `openSession` over a transport the host provides gives one state with the agent's ordered transcript, its prompts under the agent endpoint's reader rules, and what the owner sent, followed to a final state, with no Node code. The ACP bridge's prompt checks and `@cotal-ai/workspace/owner-session`'s frame reading now use it, so a prompt whose options share an id is no longer offered, and the `cotal console` tool-call view drops a frame another sender put on an agent's event channel, and shows tool arguments and results only from the payload rail.
