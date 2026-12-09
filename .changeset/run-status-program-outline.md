---
"@cotal-ai/core": minor
"@cotal-ai/runtime": minor
"@cotal-ai/manager": minor
---

`run-status` accepts `outline: true` and then answers with the recorded program's outline: every step its source writes, nested the way step keys nest. A viewer can draw the whole program before its run reaches it. A program the answering Manager refuses to parse is reported as `outlineUnreadable` beside its hash. The Manager contract is revision 63.
