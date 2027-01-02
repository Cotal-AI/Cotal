---
"cotal-ai": patch
"@cotal-ai/seat": patch
---

On Linux, `journalctl --user --unit cotal-daemon.service` shows what the background service writes for as long as it runs. The service moves to its own copy of the program when it starts, and its lines stopped there. The journal gets the same text as the service's own log, with the time in front and sign-in tokens replaced.
