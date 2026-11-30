---
"@cotal-ai/connector-opencode": patch
---

An OpenCode agent, 1.x and 2.x, now ties each owner turn to the run its event plane shows it in, so `sent` lists the turn with that run and an ACP thread's `session/load` places the owner's words just before their run. The owner's prompt is sent under a message id the connector chooses (`id` on 2.x, `messageID` on 1.x), which OpenCode keeps. The run its user message opens (2.x), or the run its answering assistant opens through `parentID` (1.x), is matched back to the turn. A prompt that is not an owner's turn ties nothing.
