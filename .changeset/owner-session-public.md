---
"@cotal-ai/owner-session": patch
"@cotal-ai/workspace": patch
"@cotal-ai/acp": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---

A web page or terminal client can now read an agent's session from the new public package `@cotal-ai/owner-session`: `openSession` over a transport the host provides gives one state with the agent's ordered transcript, its prompts under the agent endpoint's reader rules, and what the owner sent, followed to a final state, with no Node code. Three existing readers take some of its helpers and keep their own state: the ACP bridge checks prompts with its `promptRefusal`, `plainOptions` and `neutralise`, so a prompt whose options share an id is no longer offered; `@cotal-ai/workspace/owner-session` reads frames with its `decodeFrame` and pairs history with its `companionOf`; and the `cotal console` tool-call view uses the same decoder, so it drops a frame another sender put on an agent's event channel and shows tool arguments and results only from the payload rail. The ACP bridge also no longer offers a prompt whose full read names another prompt or is already sent or closed.
