---
"@cotal-ai/connector-core": patch
---

`cotal_connection_status` says when this session is still delivering its oldest waiting message while it reads `stalled`. A long turn can keep its messages in the queue, so a turn over ten minutes gave the word "stalled" without a reason, and agents reported it as lost delivery or reconnected for nothing. The new field `stallReason` says that a delivery is under way and that reconnecting does not clear it, and the note of `cotal_reconnect` carries the same words. The state itself is unchanged, and a queue whose oldest message nothing is delivering reads `stalled` without that field.
