---
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
---

Remote and pooled Managers can request a short-lived credential to keep a sleeping seat visible. The authority checks the Manager's serve epoch and the seat's active lifecycle, and records the keeper in the Manager credential family so it can be evicted separately from the Manager's serving connection.
