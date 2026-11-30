---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

Report a timed-out broker connection before watch starts as `TARGET_UNAVAILABLE` (exit 2) in JSON and as a connection timeout in plain output. Watch still reports failures after it connects separately.
