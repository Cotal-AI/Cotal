---
"@cotal-ai/connector-opencode": patch
---

When OpenCode ends while its agent is running, Cotal now says so and says why where it knows: the last line of the agent's boot log under `.cotal/opencode-boot` has OpenCode's exit code, and the reason when the agent ended because OpenCode had unloaded the Cotal plugin. Until now an agent in a terminal left no line at all, and one without a terminal said that OpenCode had ended before the session was ready.
