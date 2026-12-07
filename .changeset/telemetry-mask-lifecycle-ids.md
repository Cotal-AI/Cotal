---
"@cotal-ai/cli": patch
---

Regular telemetry now masks a Manager instance ID, or any other lifecycle ID, in error text as `<id>`. Before, `models --on`, `attach --on`, `run start` and other commands sent the full ID when a pinned Manager did not answer or was refused. The local message keeps the ID.
