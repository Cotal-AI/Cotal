---
"@cotal-ai/cli": patch
---

Keep private child output out of command telemetry when a service exits before readiness, including when a restart reports the failure. The local report still shows the diagnostic line and exit status.
