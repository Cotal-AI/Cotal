---
"cotal-ai": patch
---

`cotal update --self` no longer stops a running background service to repair it. While the recorded service still runs from a program that is missing, or while an older updater's interrupted-update record needs repair, it refuses, stops nothing and keeps the recorded state, and names the step that lets the repair run.
