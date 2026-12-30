---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
---

Workflows retry a helper's spawn while its name is still reserved for retirement. The retry keeps the same spawn request, checks current rights with the Manager, and stops after 30 seconds of waiting or on cancellation.
