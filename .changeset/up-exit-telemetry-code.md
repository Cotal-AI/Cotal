---
"@cotal-ai/cli": patch
---

`cotal up` refusals and degraded starts that exit 1 now give regular telemetry a typed code and fixed text instead of an error with no code. Exit codes and printed output are unchanged.
