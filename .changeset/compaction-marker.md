---
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/web": minor
"cotal-ai": minor
---

A viewer can now see when an agent compacts its context inside a running turn. The Claude Code and OpenCode 2.x connectors publish a `cotal.context.compaction` event with an attempt id and a phase of `started`, `completed`, `failed` or `skipped`, and the reason `auto` or `manual` where the app says which. The value is closed: it never carries the summary, the instructions, error text or token counts, and a producer refuses anything else. Claude Code publishes from the plugin's `session.compact` hook for automatic compactions and from the structured seat's compaction status. A compaction between turns publishes nothing. `cotal console` and the dashboard's raw frame text print a plain line for each phase.
