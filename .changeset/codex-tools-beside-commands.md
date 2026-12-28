---
"@cotal-ai/connector-codex": patch
---

A Cotal tool that Codex calls in the same response as a shell command runs at once. Codex held the call back until the command returned, so an agent's direct message or status check could hang for as long as the command ran. This holds for agents Cotal starts and for the Codex plugin. To refresh the plugin, run `cotal update` or `cotal setup`.
