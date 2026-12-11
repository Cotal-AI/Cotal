---
"@cotal-ai/manager": patch
---

A once task whose helper is despawned now names who asked: its cancel carries `requester`, and a helper stopped because its parent left names that parent as `parent`. The manager no longer logs that such a task waits for its deadline terminal, since the helper's proved exit already cancels it.
