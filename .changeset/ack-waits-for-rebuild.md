---
"@cotal-ai/connector-core": patch
---

A reconnect no longer makes an agent see the same message twice. A message the agent took in while its connection was being rebuilt is now acknowledged once the new connection is ready, instead of failing and being delivered again a minute later. An acknowledgement that still cannot be made, because the inbox was replaced or the wait ran out, is reported as before.
