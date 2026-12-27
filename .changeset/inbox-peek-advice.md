---
"@cotal-ai/connector-core": patch
---

A `cotal_inbox` peek no longer tells an agent to read without `peek` for messages that its connector delivers itself, on every connector but an interactive Claude Code session. Such a read takes only pull-only messages, and in focus mode also the channel posts held since the agent entered it. The peek now says so and that the connector delivers the others. It doesn't name the end of the turn, because Pi and Hermes deliver earlier.
