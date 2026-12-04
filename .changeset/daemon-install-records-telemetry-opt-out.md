---
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

A daemon installed or repaired with `DO_NOT_TRACK=1`, `COTAL_TELEMETRY_DISABLED=1` or `COTAL_TELEMETRY=off` now stays off. The background service starts with its unit's environment and never saw those variables, so it reported at the level in `~/.cotal/telemetry.json`, `regular` by default. The install or repair now records `off` in that file before the service starts. An install without those variables never switches a recorded `off` back on. The unit files are unchanged, so an update does not rewrite or restart the service. `docs/telemetry.mdx` now says which processes the variables reach.
