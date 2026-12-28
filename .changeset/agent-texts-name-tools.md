---
"@cotal-ai/connector-core": patch
---

Three texts that agents read no longer send them to the `cotal` command line. An agent that gets a checkpoint is told how to answer it with its own tools, as it already was for an ask. The two `cotal_inbox` notes about dropped posts say to ask the user. The example of `cotal_spawn` now shows a helper for a single job with `once: true`.
