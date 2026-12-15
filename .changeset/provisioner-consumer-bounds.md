---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/auth": minor
"@cotal-ai/cli": minor
"@cotal-ai/linear": minor
"@cotal-ai/manager": minor
---

A `provisioner` credential's JetStream consumer grants are pinned to one target. A credential minted without a target carries the stream, bucket, channel registry and ACL registry grants and no `DM`, `DLV` or `TASK` consumer row. A caller that creates an agent's durables or inspects their consumer info passes `MintOpts.provisionTarget`, built with `provisionTargetFor`. Each `CONSUMER.CREATE` row then names that target's durable and filter, and each `CONSUMER.INFO` row names that target's durable. A target with `consumerInfoOnly: true` keeps the base grants and adds only that target's `DLV` `CONSUMER.INFO` row.
