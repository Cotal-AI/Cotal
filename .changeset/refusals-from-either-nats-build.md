---
"@cotal-ai/core": patch
---

A program that loads the NATS library with `require` and hands its connection to `@cotal-ai/core` is told at once that the broker refused a call: `permission-denied`, and nothing ran. Since 0.228.1 such a call waited its whole deadline and then answered `deadline-exceeded` with outcome `unknown`.
