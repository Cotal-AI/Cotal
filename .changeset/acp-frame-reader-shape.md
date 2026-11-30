---
"@cotal-ai/workspace": patch
---

The ACP bridge's frame reader reads a seat's payload message of any shape as no frame instead of throwing in the live tap, and ignores a frame the seat's emitter would refuse to write: an empty or missing epoch, thread or run, or a seq that is not a non-negative integer.
