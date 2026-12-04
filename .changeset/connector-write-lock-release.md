---
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

A connector Repair or extension change that fails because Cotal cannot record which copy the process is using no longer blocks later changes. Before, a long-running host kept the lock after that failure, so the next Repair on the same computer waited for the host to exit, and the host's own next change skipped the side-by-side copy.
