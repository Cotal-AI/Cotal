---
"@cotal-ai/auth": patch
---

Report an explicit device approval denial as `PERMISSION_DENIED` in login telemetry without sending provider details. Keep exit 1 and leave the session unchanged.