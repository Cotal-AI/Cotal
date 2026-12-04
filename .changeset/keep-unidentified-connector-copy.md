---
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

After Cotal sets aside an unreadable connector selection, it no longer removes the connector copy that record named. Before, the next connector change or a rolled-back update deleted that copy. Cleanup now removes only copies that a connector change made or replaced.
