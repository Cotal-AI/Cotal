---
"@cotal-ai/core": patch
---

An endpoint describe that gets no reply now waits longer between its repeat requests, so a 10 second wait sends about 8 requests where it sent about 40. The gap starts at 250 ms and doubles up to 2 seconds inside the same deadline, so a manager that registers late is still found, at most 2 seconds after it registers.
