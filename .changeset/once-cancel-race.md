---
"@cotal-ai/manager": patch
---

A once spawn that fails no longer logs "cannot transition cancelling -> cancelling". The failed spawn and its seat's exit both cancel the spawn's task, and the Manager now runs those cancels one after another, so the second finds the task already cancelled instead of trying to move it to `cancelling` again.
