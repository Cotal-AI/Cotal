---
"@cotal-ai/manager": patch
"@cotal-ai/pi": patch
---

Waking a sleeping Pi agent after a Manager restart keeps its saved conversation, including in custom Pi session folders. A wake starts a new conversation only when the Manager can confirm the saved file is missing.
