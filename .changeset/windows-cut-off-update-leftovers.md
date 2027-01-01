---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

On Windows, `cotal update --self` removes what an earlier update left in the temporary folder when it was cut off, 60 to 130 MB each time. It does so a day later, and only when nothing of that update still runs.
