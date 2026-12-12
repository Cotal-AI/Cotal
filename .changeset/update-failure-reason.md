---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

A failed update now reports its reason in telemetry when telemetry is on: the event carries a fixed reason for the failure, with no values. The update names that reason where its own code decides to fail, such as "staged pre-install check refused" or "update snapshot refused", and never reads it from printed text, which can hold package names, hosts and other program output. A staged timeout is named as a timeout only when the updater stopped the step itself. A failure with no named reason sends its error code only.
