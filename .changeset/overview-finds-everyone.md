---
"@cotal-ai/connector-core": patch
---

`cotal_overview` with `agent` now finds every participant that `cotal_roster` lists, by display name or by instance ID, and says what one is that is no agent. It looked only at agents, so it said "No agent named … is present" about a person in `cotal chat` or an endpoint that the roster showed. Without `agent`, it now counts and shows chat sessions beside the agents. When several participants share the name, the reply lists them with their instance IDs. A gateway host may return the optional `id` and `kind` of each participant in `OverviewPresence`, so that its viewer finds the same participants without a connection.
