---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

A Manager now publishes the anchors of its session signing keys in its own service status, as `sessionAnchors`. The first anchor is in the status the registration writes, and a renewed key signs only after its anchor is written there. If that write fails, the current key keeps signing until its window ends. Core keeps the stored anchors through supervisor writes and through instance writes that name none, within one process epoch. Nothing reads the field yet.
