---
"@cotal-ai/core": minor
"@cotal-ai/cli": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-codex": minor
"@cotal-ai/connector-opencode": minor
---

A signed-in Claude Code, Codex or personal OpenCode conversation that leaves `capabilities` and `role` out of `cotal_connect` now asks the approval page to show the default role ticked beside spawn and run. The plugin sends `role:default` in `suggested` only to a mesh that advertises `cloudCapabilities.conversationIdentityRoleSuggestion` version 1, only on a new request, and never when the call named a role or passed an empty `capabilities` list. A mesh without that key gets `["run","spawn"]` as before, and `conversationIdentitySuggestions` stays at version 1. It is never a grant: the person can untick it, and the issued grant is what they approved.

A gateway conversation that holds a role now claims a request from the role's queue only when it reads its inbox, so an idle conversation or one with no reader no longer holds a copy that a worker of the same role could take. When a conversation stops, by `cotal_disconnect` or otherwise, it returns the requests it claimed and did not take to the queue at once instead of after the 60 second ack wait, and a request it took, or showed in part, stays with it. A role holder that is not on-demand, such as a managed worker, stops as before. A request that was returned to the queue now counts as waiting for the wake, `cotal_wait` and `cotal_overview`. `EndpointOptions.taskConsume` and `AgentConfig.taskConsume` select `on-demand` claims, and `core` exports `conversationSuggestedFor`.
