---
"cotal-ai": patch
"@cotal-ai/manager": patch
---

A manager that cannot read its note of interrupted workflow runs now leaves the file in place and logs why. Before, it took the file for an empty one: the next start deleted it, or the next interrupted run replaced it, and the runs it named were no longer continued on their own.
