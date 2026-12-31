---
"@cotal-ai/auth": patch
---

`cotal login` finds an approval that comes shortly before the device code expires. Its last poll is
now sent two seconds before the expiry. Until now it could be a whole poll interval earlier, and an
approval after it ended in "the device code expired".
