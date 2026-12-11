---
"@cotal-ai/seat": minor
"@cotal-ai/manager": minor
---

A seat can now be released for a handover only with its custodian's acknowledgement, under the generation its Manager holds. `adoptSeatHeld` returns a handle with no `release` and a `handOver()` that resolves with the released generation only once the custodian replied. A lost reply is checked with a read-only `hello`, whose reply now carries `released`, and is never taken as a release. Only that read reporting the same generation with `released: false` reads as not released; a missing field, a later generation, or no answer reads as an unknown outcome. The scoped `pty` runtime gains `handoverRefusal(reference)` and `handover(reference)` for its own scoped seats. No caller uses them yet, and a plain stop still stops every seat.
