---
"cotal-ai": patch
"@cotal-ai/connector-opencode": patch
---

An OpenCode 2 agent takes messages again once a turn has ended in which OpenCode asked for a permission that Cotal could not turn into a prompt, such as one for a command that holds half an emoji. Such an ask stays with OpenCode and opens no prompt in Cotal. Before, it stopped the agent from reading OpenCode's events, so the agent stayed busy and took no more messages until it was restarted.
