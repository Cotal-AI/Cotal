---
"@cotal-ai/lang": minor
---

`outline(source)` lists every effect and scope a program's source writes, nested the way step keys nest, with nothing run. A viewer can draw a whole program before its run reaches it and place each journalled step on it. The outline marks what the source cannot say: a branch on a value and a loop are listed as such, a fan-out's and a `waitUntil`'s branch keys are the run's, and a computed persona has no name.
