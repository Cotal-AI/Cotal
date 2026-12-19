---
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
---

Add the presence check needed to confirm that an endpoint visibility change is in force. The check names old serving credentials that still need verified eviction and requires repeated clean roster reads over six seconds. Tests also check that serving credentials have no presence write grants. This does not activate endpoint visibility rules or change existing grants.
