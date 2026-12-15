---
"cotal-ai": patch
---

A foreground `cotal up --user-auth` starts its auth service again when that service stops by itself. A later `cotal up` starts it again when it finds the service ended by itself beside a running broker and delivery. The foreground up waits longer between tries and makes up to 5 tries in 10 minutes, and only while the broker and delivery are running and no stop is pending. If the service stops again after the 5th try, the foreground up says so, exits 5, and makes no further try for 10 minutes. A stop you request is never undone.
