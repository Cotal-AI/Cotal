---
"@cotal-ai/manager": patch
---

An update of the background service is no longer blocked by a restart request that a Manager refused. When a Manager with more than 50 agents did not answer for a while, the background service asked it to prepare a restart, and the Manager refused. The service could not take that request back, so its updates were refused with "another lifecycle operation holds a hosted Manager" until that Manager restarted.
