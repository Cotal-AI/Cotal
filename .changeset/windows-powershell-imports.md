---
"cotal-ai": patch
---

Windows background service helpers explicitly load the system PowerShell modules they need so that automatic module discovery does not stall hosted Manager startup or other service operations.
