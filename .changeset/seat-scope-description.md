---
"@cotal-ai/seat": patch
---

A seat's systemd scope now carries the description `cotal seat <seat id>` instead of its command line, so the scope's properties and the user journal no longer show install paths or the run marker. Nothing reads the description to identify a seat; a seat scope is still identified by its unit name and invocation.
