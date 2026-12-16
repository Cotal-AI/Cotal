---
"@cotal-ai/seat": patch
"@cotal-ai/manager": patch
"@cotal-ai/cli": patch
---

On Linux, `cotal manager seats --stop-held <seat-id>` ends one agent that a background-service Manager handed to its custodian. A Manager that starts after an owner revoked or retired an agent's lifecycle ends that agent at start.

`--stop-held` asks for confirmation, or takes `--yes`. It ends the agent's process only and leaves its credentials and authority for that Manager's next start to retire. Until then `cotal manager seats` lists the agent as ended, and its JSON rows carry `instanceId`, `lifecycleUid` and `releasedAt`. `cotal doctor auth` lists held and ended agents and says when it cannot read the custody store.
