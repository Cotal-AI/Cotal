---
"@cotal-ai/auth": patch
"cotal-ai": patch
---

The sign-in service's one-minute cleanup no longer reads the record of every unexpired sign-in again. It reads a record it has checked only once more, after that record has expired. Before, each unexpired record cost one broker read a minute.
