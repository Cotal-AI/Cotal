---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal update` now brings the homes of stopped systemd service units to the new connector set. A home it cannot reseed is reported on stderr and the update's result is unchanged.
