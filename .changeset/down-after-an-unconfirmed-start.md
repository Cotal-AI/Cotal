---
"@cotal-ai/cli": patch
---

`cotal down` no longer refuses because of a service whose start was never confirmed and whose process
is gone. It used to name only the status command, which changes nothing. For an unsettled stop of a
gone process it now names the `cotal service stop` command that settles it.
