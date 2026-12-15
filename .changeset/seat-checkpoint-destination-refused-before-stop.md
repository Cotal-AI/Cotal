---
"@cotal-ai/cli": patch
---

`cotal down --preserve-state` refuses before it stops anything when the folder for the seat checkpoints holds something that is not this cut's own capture, and says to move that folder aside. A seat that cannot be captured after the cut is committed ends the command as a partial result, exit 4, with the way to repeat it, and a refused capture leaves no empty checkpoints folder behind. A capture also removes staging folders an earlier killed capture of the same destination left.
