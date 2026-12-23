---
"@cotal-ai/auth": patch
"cotal-ai": patch
---

The sign-in service's one-minute cleanup no longer schedules another read of every unexpired sign-in record. It schedules one more read of a record it has checked, after that record has expired. Before, each unexpired record cost one broker read a minute.
