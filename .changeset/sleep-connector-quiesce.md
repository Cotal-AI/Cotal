---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/pi": patch
---

Add `Connector.supportsSleep`, the authenticated `quiesce` and `unquiesce` control gate in `@cotal-ai/connector-core`, and sleep support for managed Pi seats. While quiesced, a seat suppresses presence writes and holds incoming deliveries unacked across heartbeats and reconnects until `unquiesce` lifts the gate or the seat exits cleanly.
