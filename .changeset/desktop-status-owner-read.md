---
"cotal-ai": patch
---

Desktop status checks the installed background service's identity once instead of twice. On Windows this avoids a second Task Scheduler read on every status update.
