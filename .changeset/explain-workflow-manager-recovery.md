---
"@cotal-ai/runtime": patch
"@cotal-ai/cli": patch
---

Explain that restarting a stopped broker-only stack does not restore workflow hosting. Keep its broker-only restart command and tell the operator to check for a Manager in that space before retrying a hosted start.
