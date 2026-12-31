---
"@cotal-ai/auth": patch
---

`cotal login` finds an approval that comes shortly before the device code expires. Its last poll
could be a whole poll interval before the expiry, and an approval after it ended in "the device code
expired". That last poll is now sent two seconds before the expiry.
