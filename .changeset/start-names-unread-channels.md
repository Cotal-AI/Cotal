---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
---

An agent that starts while its connection keeps breaking can miss the posts its channels already had. The next `cotal_inbox` reply now names those channels and points to `cotal_history`. Before, only the connector's log said it. `@cotal-ai/core` exports `EarlierPostsUnreadError`, which the endpoint emits as `error` in that case.
