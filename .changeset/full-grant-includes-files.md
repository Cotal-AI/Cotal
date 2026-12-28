---
"@cotal-ai/auth": minor
"@cotal-ai/manager": minor
---

`cotal auth grant <name> --full` now also gives `artifacts`, so the person can send and open files, and so can the agents they start. Existing grants stay as they are until you grant them again. To leave files out, name the list yourself with `--scope`.
