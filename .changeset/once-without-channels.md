---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

A `once` task now also runs on a Claude Code agent in a terminal that starts without Channels, for example on an account billed through the API. Cotal's command module wakes the agent for the task, as it already does for its messages. The start still fails when the module can't attach either, and the error names what to do. A start that is stopped while it waits for the module now ends at once and says that it was stopped. A start that ends because its parent agent left or because the agent stopped itself is now reported as cancelled with that reason; before, its caller never got a result.
