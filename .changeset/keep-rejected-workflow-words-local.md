---
"@cotal-ai/cli": patch
---

Keep rejected workflow argument text out of `cotal run` telemetry. The parser still explains the refusal locally. Telemetry keeps the usage code, a fixed diagnostic, and recognized flag names.
