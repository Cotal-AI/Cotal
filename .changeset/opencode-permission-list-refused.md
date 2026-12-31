---
"@cotal-ai/core": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/connector-core": patch
"@cotal-ai/manager": minor
"@cotal-ai/cli": minor
---

OpenCode refuses a new agent whose persona or launch options carry `launchOptions.permissions`, on every way of starting one, and names the `launchOptions.permission` map to use instead. OpenCode ignored that list, so the rule in it was never in force. An agent that already has a record still wakes, resumes and recovers. The Manager then says in its log and on the agent's row that the rule is not in force. `cotal ps` shows every startup notice as `startup notice`, the idle-wake notice included, which it showed as `no idle wake` before. An inline manifest launch that is refused for its owner leaves the saved launch file of that run as it was.
