---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

A damaged update recovery record does not stop the daemon from starting or `cotal update --check` from reporting. The daemon starts with automatic updates paused, `cotal update --check` ends in its usual report with one warning, and the record stays where it is. `cotal update` and `cotal update --self` exit 2 with `LIFECYCLE_BLOCKED`, print one line and do not start an update.
