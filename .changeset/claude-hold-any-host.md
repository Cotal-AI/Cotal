---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code conversation stays reachable under any app that stops idle sessions, not only T3 Code. The plugin asked for its keep-alive hold only when Claude Code reported an `sdk-*` or `t3-code` entrypoint, so a conversation that Orca ran lost its Cotal connection about 30 minutes after its last turn and was never told when the person approved its request. The plugin now asks for the hold in every session that Claude Code's own terminal did not start: one with the Agent SDK's version in its environment, or with any entrypoint other than `cli`. It also asks while a request waits for the person's approval, and the Stop hook insists on a hold for a pending request as it does for a connection. A hold costs one short turn about every two hours while the conversation is otherwise idle; sessions in Claude Code's own editor extensions now get one too.
