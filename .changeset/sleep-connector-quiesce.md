---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/pi": patch
---

Add `Connector.supportsSleep`, the authenticated `quiesce` and `unquiesce` control gate in `@cotal-ai/connector-core`, and sleep support for managed Pi seats. While quiesced, a seat suppresses presence writes and holds incoming deliveries unacked across heartbeats and reconnects until `unquiesce` lifts the gate or the seat exits cleanly. A refused `quiesce` never leaves the gate half-raised: a connector handler that fails or throws after latching has the gate lifted again, a held workflow turn or an in-flight turn pull refuses the quiesce, and a Pi seat persists its session id before the gate rises so a failed write answers `{ ok: false }` with the seat still live.
