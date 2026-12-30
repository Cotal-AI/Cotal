---
"@cotal-ai/connector-opencode": patch
"cotal-ai": patch
---

An OpenCode agent's permission rules now hold for the helpers it starts. If a persona's `launchOptions` deny a tool, such as `permission: {bash: deny}`, a helper the agent started with OpenCode's subagent tool could still use it. Tools the rules don't match keep their existing permissions. A rule that allows a tool now holds for the helpers as well, also where your OpenCode config denies it. An agent definition of your own that allows a tool keeps it. Restart the agent for the rules to apply.
