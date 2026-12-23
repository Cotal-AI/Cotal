---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

After `cotal space delete`, `cotal history`, `cotal who` and `cotal channel members` say that the space's streams are gone and that `cotal up` creates them again, with the code `TARGET_UNAVAILABLE` and exit 2, as `cotal send` does. They used to answer `stream not found`, and on an open space `cotal who` showed an empty roster.
