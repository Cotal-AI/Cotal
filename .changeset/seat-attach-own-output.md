---
"@cotal-ai/seat": patch
---

An attach to a seat whose program has already exited now gets the saved output before the exit is reported, also on a busy computer. Two attaches that start at the same moment each get their own output, and an attach that is ended early gets nothing more.
