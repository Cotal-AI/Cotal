---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

On Linux, Cotal no longer trusts an update record that says a check for updates reached the install step. A check never gets that far, so the record is damaged, and Cotal says it couldn’t check.
