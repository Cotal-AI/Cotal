---
"@cotal-ai/core": minor
"@cotal-ai/cli": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-codex": minor
"@cotal-ai/connector-opencode": minor
"cotal-ai": minor
---

A signed-in Claude Code, Codex or personal OpenCode conversation that leaves `capabilities` and `role` out of `cotal_connect` now asks the approval page to show the default role ticked beside spawn and run. The plugin sends `role:default` in `suggested` only to a mesh that advertises `cloudCapabilities.conversationIdentityRoleSuggestion` version 1, only on a new request, and never when the call named a role or passed an empty `capabilities` list. A mesh without that key gets `["run","spawn"]` as before, and `conversationIdentitySuggestions` stays at version 1. It is never a grant: the person can untick it, and the issued grant is what they approved.

A gateway conversation that holds a role now claims a request from the role's queue only when it reads its inbox with room to show it, or when `cotal_wait` is about to return it, so an idle conversation or one with no reader no longer holds a copy that a worker of the same role could take. A claim that the reply cannot show goes back to the queue unseen. A claim that finds only another holder's unacked copy hides it for the consumer's own ack wait, and a request nobody was delivered is never hidden. When a conversation stops, by `cotal_disconnect` or otherwise, it returns the requests it claimed and did not ask to take at once instead of after the 60 second ack wait. A request it asked to take, or showed in part, stays with it, whether the delivery daemon answered busy or its answer was lost, and a later read asks again, however the earlier asks ended; a request whose return could not be sent, as during a reconnect, stays held too; a direct message it holds is never returned. A role holder that is not on-demand, such as a managed worker, stops as before. Breaking for an embedder of `GatewayHost`: every connection it opens or finds with a role must have `taskConsume: "on-demand"` in its `AgentConfig`, and the gateway refuses one without it, naming the field, and disconnects it before any tool runs. A request that was returned to the queue counts as waiting for the wake, `cotal_wait` and `cotal_overview`, read from the consumer's counts without claiming anything. `EndpointOptions.taskConsume` and `AgentConfig.taskConsume` select `on-demand` claims, `cotal mcp` uses them, and `core` exports `conversationSuggestedFor`.
