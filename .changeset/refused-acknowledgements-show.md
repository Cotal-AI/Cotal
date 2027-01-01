---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-hermes": patch
---

An agent says so when its broker refuses message acknowledgements. That happens on a nats-server 2.16 that was configured without `feature_flags { js_ack_fc_v2: false }`. Messages arrive there again and again while the connection looks fine. `cotal_connection_status` now reports `degraded` and names the missing line, and the log has one line for it in place of one per message. A Hermes agent on Windows that is not ready after 90 seconds names it too.
