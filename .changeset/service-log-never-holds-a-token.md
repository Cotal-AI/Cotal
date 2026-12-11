---
"cotal-ai": patch
---

The background service's log no longer holds a string shaped like a sign-in token on any platform, even when the string reaches the service in two writes. The service replaced such a string with a placeholder one write at a time, so a string split across two writes was written to `daemon.log` in part or whole on Linux and Windows. It now replaces it on the whole line, in the one place that puts the time in front of each line, and the macOS log gets the same replacement. The two startup refusal lines keep their text apart from that replacement.
