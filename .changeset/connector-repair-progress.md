---
"cotal-ai": minor
---

The Cotal app shows "Updating agent app connectors for <space>" with the elapsed time while a hosted Manager repairs its connectors at start, and offers one Repair action only when that start ends refused. The daemon publishes the repair as a `startupPhase` of `{ kind: "connector-repair", startedAt }` on the Manager's status and clears the earlier refusal when the repair starts, so the app does not read reason strings.
