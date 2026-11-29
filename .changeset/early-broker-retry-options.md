---
"@cotal-ai/cli": patch
---

After a broker exits before startup finishes, keep the original startup options in the recovery instruction so a foreground restart stays in the terminal.
