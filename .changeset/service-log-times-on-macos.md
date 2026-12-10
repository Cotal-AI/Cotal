---
"cotal-ai": patch
---

The background service's log on macOS now starts every line with the UTC time it was written, as it already does on Linux and Windows. launchd opens `daemon.log` and hands it to the daemon, so the daemon now puts the time in front of each line as it writes it, with no change to the service's launch entry or its recorded digest. The launch line is not written there, the log is still not bounded or archived, and the lines it already holds keep no time. The two startup refusal lines keep their text, with no time in front, as on the other platforms.
