---
"cotal-ai": patch
"@cotal-ai/connector-opencode": patch
---

A permission or question that an OpenCode subagent asks in the background now stays open in Cotal when the agent's own turn ends. Before, the prompt was withdrawn there while OpenCode still waited, so nobody could answer it from Cotal. A permission prompt for a very long command now always names the tool and says how large its input is.
