---
"@cotal-ai/core": minor
"@cotal-ai/cli": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-codex": minor
"@cotal-ai/connector-opencode": minor
---

A signed-in Claude Code, Codex or personal OpenCode conversation that leaves `capabilities` and `role` out of `cotal_connect` now asks the approval page to show the default role ticked beside spawn and run. The plugin sends `role:default` in `suggested` only to a mesh that advertises `cloudCapabilities.conversationIdentityRoleSuggestion` version 1, only on a new request, and never when the call named a role or passed an empty `capabilities` list. A mesh without that key gets `["run","spawn"]` as before, and `conversationIdentitySuggestions` stays at version 1. It is never a grant: the person can untick it, and the issued grant is what they approved.

A gateway conversation that holds a role now claims a request from the role's queue only when it reads its inbox, so an idle conversation or one with no reader no longer holds a copy that a worker of the same role could take. A conversation that stops returns the copies it held and did not take to the queue at once instead of after the 60 second ack wait; a copy it took stays with it, and a continuous worker that stops behaves as before. `EndpointOptions.taskConsume` selects `on-demand` claims, and `core` exports `conversationSuggestedFor`.
