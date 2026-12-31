---
"@cotal-ai/connector-core": patch
---

`cotal_connection_status` says why it reads `stalled` when one long turn is the cause. A turn keeps its messages in the queue until it ends, so any turn over ten minutes gave the word "stalled" without a reason, and agents reported it as lost delivery or reconnected for nothing. The new field `stallReason` names the running turn, and the note of `cotal_reconnect` carries the same sentence. The state itself is unchanged: a queue nobody works on still reads `stalled`, without that field.
