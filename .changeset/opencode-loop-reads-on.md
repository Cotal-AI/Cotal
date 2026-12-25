---
"cotal-ai": patch
"@cotal-ai/connector-opencode": patch
---

An OpenCode 2 agent takes messages again once a turn has ended in which OpenCode asked for a permission that Cotal cannot show, such as one for a command that holds half an emoji. Such an ask waits for an answer in OpenCode's own dialog, and the agent's log says why. Before, that ask stopped the agent from reading OpenCode's events, so it stayed busy and took no more messages until it was restarted.
