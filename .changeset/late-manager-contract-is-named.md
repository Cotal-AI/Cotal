---
"@cotal-ai/runtime": patch
---

`cotal run` commands say what happened when a busy Manager or a slow connection leaves no time to read the Manager's contract. They printed an internal sentence such as "the closure walk exceeded its 1810ms budget", ended with exit 1 and, with `--json`, printed no JSON. They now say that the request was not sent and that it is safe to run the same command again, also for `cotal run start`, and end with `OPERATION_FAILED`, exit 5.
