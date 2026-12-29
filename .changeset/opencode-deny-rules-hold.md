---
"@cotal-ai/connector-opencode": patch
---

A `deny` rule in your OpenCode config or a project's now holds for the agents Cotal starts. Until now a launch allowed every tool and overrode it, on OpenCode 1.x and 2.x. Some agents can therefore do less after this update. An `ask` rule in your config or a project's still counts as `allow`, so agents don't stop to ask. One that you give to a single agent, or in `launchOptions.permission`, still asks. OpenCode's helper agents keep their own limits too: `explore` can no longer edit files or use Cotal tools. With `"*": "deny"` an agent keeps the four tools it needs to read messages, answer, post and end its turn; name any other tool it should have. `launchOptions.permission` and `askPermissions` work as before.
