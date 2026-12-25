---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/pi": patch
---

A connection with a static credential now takes its channel rights from the credential the broker accepted, so a channel that an owner adds or removes takes effect after the credential renews, without a restart. Where a connection cannot confirm its rights, its tools say that they are last known or unknown. A credential whose channel permissions cannot be read no longer falls back to the launch lists: channel posts and joins are refused with that reason, and stored channel copies wait. A channel family with an excluded channel is shown as partly allowed.
